import assert from 'node:assert/strict';
import { INITIAL } from '../editor/initial';
import { makeDraft, type DraftEngine } from '../editor/store';
import {
  loadAgentRuntimeSidecar,
  resetAgentRuntimeStoreMemory,
} from '../persist/agentRuntimeStore';
import {
  loadExternalProposal,
  saveExternalProposal,
  type StoredExternalProposal,
} from '../persist/externalProposalStore';
import { docFromTimeline, saveProject } from '../persist/projectStore';
import { kvSet } from '../persist/sharedKv';
import { saveAutomaticVersion } from '../persist/versionStore';
import type { AgentContext } from './context';
import { ExternalBridgeRuntime, type ExternalBridgeBinding } from './external-bridge-runtime';
import { loadRecoveredAgentSession } from './useAgentPersistence';
import {
  captureExternalToolActions, checkpointExternalEditSession, createExternalEditSession,
  rebaseExternalEditSession, restoreDraftingExternalEditSession, revisionOf, reviewExternalEditSession,
} from './external-edit-session';
import { storedExternalSession } from './external-bridge-session';
import { ExternalSessionRunLedger } from './external-run-ledger';

const base = docFromTimeline({ ...INITIAL, items: [] });
const projectId = `external-draft-${crypto.randomUUID()}`;
const records: StoredExternalProposal[] = [];
resetAgentRuntimeStoreMemory();

function context(draft: DraftEngine): AgentContext {
  return {
    commands: draft.commands,
    getState: draft.getState,
    getDoc: draft.getDoc,
    getCreativeMode: () => null,
    templates: [],
    audio: [],
    getProjectId: () => projectId,
  };
}

const persistence = {
  saveProject,
  saveAutomaticVersion,
  saveExternalProposal: async (id: string, record: StoredExternalProposal) => {
    records.push(structuredClone(record));
    await saveExternalProposal(id, record);
  },
};

function sessionId(value: unknown): string {
  assert(value && typeof value === 'object' && 'editSessionId' in value);
  const id = value.editSessionId;
  if (typeof id !== 'string') throw new Error('Expected external edit session to expose editSessionId');
  return id;
}

const live = makeDraft(base);
const another = { ...base.timelines[0]!, id: 'other', name: 'other', order: 1 };
const twoTimelines = { ...base, timelines: [...base.timelines, another] };
const switched = { ...twoTimelines, activeTimelineId: another.id };
const original = createExternalEditSession(twoTimelines);
original.draft!.commands.setAspect(1080, 1080, 'contain');
const aspectDraft = captureExternalToolActions(original, 'set_aspect_ratio', { ratio: '1:1' });
assert.equal(rebaseExternalEditSession(aspectDraft, switched), null,
  'a change to the live active timeline cannot retarget a draft');
const navigate = createExternalEditSession(twoTimelines);
navigate.draft!.commands.switchTimeline(another.id);
navigate.draft!.commands.setAspect(1080, 1080, 'contain');
const navDraft = captureExternalToolActions(navigate, 'manage_timelines', {});
assert.equal(rebaseExternalEditSession(navDraft, base), null,
  'a removed switch target cannot fall through to a different timeline');
assert.equal(rebaseExternalEditSession(navDraft, { ...twoTimelines, mediaFolders: [{ id: 'folder', name: 'New' }] })
  ?.draft?.getDoc().activeTimelineId, another.id, 'a valid explicit switch remains replayable');

// Removing/hiding the active tab chooses the first remaining visible tab.
// A later explicit switch can mask an edit routed to the wrong intermediate tab.
for (const operation of ['delete', 'hide']) {
  const third = { ...another, id: 'third', name: 'Third', order: 2 };
  const three = { ...twoTimelines, timelines: [...twoTimelines.timelines, third] };
  const session = createExternalEditSession(three);
  const commands = session.draft!.commands;
  if (operation === 'delete') commands.deleteTimeline(three.activeTimelineId);
  else commands.setTimelineHidden(three.activeTimelineId, true);
  commands.setAspect(1080, 1080, 'contain');
  commands.switchTimeline(third.id);
  const edited = captureExternalToolActions(session, 'manage_timelines', {});
  assert.equal(edited.draft!.getDoc().timelines.find(t => t.id === another.id)?.width, 1080);
  const checkpoint = checkpointExternalEditSession(edited);
  const changed = makeDraft(three);
  changed.commands.setTimelineHidden(another.id, true);
  const liveDoc = changed.getDoc();
  assert.equal(rebaseExternalEditSession(edited, liveDoc), null, 'implicit switch must not move edits to C');
  changed.commands.deleteTimeline(another.id);
  const restored = restoreDraftingExternalEditSession(checkpoint, changed.getDoc());
  assert.equal(rebaseExternalEditSession(restored, changed.getDoc()), null, 'an unprovable restored target must be stale');
}
function needsConfirmation(value: unknown): boolean {
  return Boolean(value && typeof value === 'object' && 'needs_confirmation' in value
    && value.needs_confirmation === true);
}

function binding(editorInstanceId: string, draft = live): ExternalBridgeBinding {
  return { projectId, editorInstanceId, baseRevision: revisionOf(draft.getDoc()) };
}

async function setRatio(
  runtime: ExternalBridgeRuntime,
  currentBinding: ExternalBridgeBinding,
  editSessionId: string,
  ratio: string,
) {
  await runtime.execute('set_aspect_ratio', { editSessionId, ratio }, currentBinding);
}

const first = new ExternalBridgeRuntime(
  projectId, 'editor-before-reload', () => context(live), () => undefined, persistence,
);
const firstBinding = binding('editor-before-reload');
const begun = await first.execute('begin_edit_session', {}, firstBinding);
const editSessionId = sessionId(begun);
assert.equal(records.at(-1)?.status, 'drafting');
assert.equal(records.at(-1)?.draftCheckpoint?.operations.length, 0);
assert.equal('draft' in (records.at(-1) ?? {}), false, 'DraftEngine is never serialized');

await setRatio(first, firstBinding, editSessionId, '1:1');
await setRatio(first, firstBinding, editSessionId, '9:16');
const persistedDraft = await loadExternalProposal(projectId);
assert(persistedDraft);
assert.equal(persistedDraft.status, 'drafting');
assert.equal(persistedDraft.draftCheckpoint?.operations.length, 2);
const guardedArgs = { editSessionId, limit: 1 };
const guarded = await first.execute('read_export_history', guardedArgs, firstBinding);
assert.equal(needsConfirmation(guarded), true);
await assert.rejects(
  first.execute('read_export_history', guardedArgs, firstBinding),
  /already pending/,
  'repeated retries cannot allocate duplicate durable approvals',
);
const pendingApproval = (await loadAgentRuntimeSidecar(projectId)).approvals
  .find((approval) => approval.status === 'pending');
assert(pendingApproval);
await first.disconnect();
assert.equal(
  (await loadAgentRuntimeSidecar(projectId)).approvals
    .find((approval) => approval.approvalId === pendingApproval.approvalId)?.status,
  'cancelled',
  'disconnect cancels orphaned pending approvals instead of restoring an allowance',
);
await loadRecoveredAgentSession(projectId, () => true);
const preservedRun = (await loadAgentRuntimeSidecar(projectId)).runs
  .find((run) => run.runId === persistedDraft.agentRunId);
assert.equal(preservedRun?.status, 'running',
  'production recovery preserves a persisted external drafting owner for reload');

const snapshots: Array<{ proposal: StoredExternalProposal['proposal']; stale: boolean }> = [];
const reloaded = new ExternalBridgeRuntime(
  projectId,
  'editor-after-reload',
  () => context(live),
  (snapshot) => snapshots.push(snapshot),
  persistence,
);
await reloaded.hydrate(persistedDraft);
const reloadBinding = binding('editor-after-reload');
const recoveredList = await reloaded.execute('list_edit_sessions', {}, reloadBinding);
assert(Array.isArray(recoveredList) && recoveredList.some((entry) => (
  entry && typeof entry === 'object' && 'editSessionId' in entry
  && entry.editSessionId === editSessionId
)), 'a refreshed editor can discover its persisted draft');
const recovered = await reloaded.execute('recover_edit_session', {
  editSessionId,
  action: 'resume',
}, reloadBinding);
assert.equal(
  recovered && typeof recovered === 'object' && 'status' in recovered ? recovered.status : undefined,
  'drafting',
  'matching revision resumes the persisted draft',
);
const freshGuarded = await reloaded.execute('read_export_history', guardedArgs, reloadBinding);
assert.equal(needsConfirmation(freshGuarded), true, 'reload requires a fresh external approval');
const freshGuard = reloaded.pendingGuard();
assert(freshGuard);
await reloaded.confirmRealTool(freshGuard.id, false);
await setRatio(reloaded, reloadBinding, editSessionId, '4:3');
assert.equal((await loadExternalProposal(projectId))?.operationCount, 3);

const originalAnimationFrame = globalThis.requestAnimationFrame;
globalThis.requestAnimationFrame = (callback) => {
  callback(performance.now());
  return 1;
};
const takeoverId = projectId + '-takeover';
const windowRuntime = (id: string) => new ExternalBridgeRuntime(
  takeoverId, id, () => ({ ...context(live), getProjectId: () => takeoverId }), () => undefined,
);
const waitingWindow = windowRuntime('waiting');
const editingWindow = windowRuntime('editing');
await waitingWindow.hydrate(null);
const draftId = sessionId(await editingWindow.execute('begin_edit_session', {}, editingWindow.binding()));
await setRatio(editingWindow, editingWindow.binding(), draftId, '9:16');
await editingWindow.execute('review_edit_session', { editSessionId: draftId }, editingWindow.binding());
await editingWindow.disconnect();
const beforeTakeover = await loadExternalProposal(takeoverId);
assert.equal(beforeTakeover?.status, 'awaiting_review');
await waitingWindow.reconcileRegistration();
await waitingWindow.reconcileRegistration();
const restoredList = await waitingWindow.execute('list_edit_sessions', {}, waitingWindow.binding());
assert(Array.isArray(restoredList) && restoredList.length === 1);
assert.equal(restoredList[0].editSessionId, draftId);
assert.equal(restoredList[0].operationCount, 1);
assert.equal(restoredList[0].status, 'awaiting_review');
await assert.rejects(waitingWindow.execute('begin_edit_session', {}, waitingWindow.binding()), /list_edit_sessions/);
assert.deepEqual(await loadExternalProposal(takeoverId), beforeTakeover);
await waitingWindow.disconnect();
await reloaded.execute('review_edit_session', {
  editSessionId,
  summary: 'three persisted operations',
}, reloadBinding);
globalThis.requestAnimationFrame = originalAnimationFrame;
assert.equal(snapshots.at(-1)?.proposal?.options[0].operations.length, 3);
assert.equal((await loadExternalProposal(projectId))?.status, 'awaiting_review');
const awaiting = await loadExternalProposal(projectId);
assert(awaiting?.proposal);
const legacyAwaitingId = `${projectId}-legacy-review`;
await kvSet(`external-proposal:${legacyAwaitingId}`, {
  sessionId: awaiting.sessionId,
  clientName: awaiting.clientName,
  approvalMode: awaiting.approvalMode,
  status: 'awaiting_review',
  baseRevision: awaiting.baseRevision,
  createdAt: awaiting.createdAt,
  operationCount: awaiting.operationCount,
  proposal: awaiting.proposal,
});
assert.equal((await loadExternalProposal(legacyAwaitingId))?.status, 'awaiting_review');
const legacyTerminalId = `${projectId}-legacy-terminal`;
await kvSet(`external-proposal:${legacyTerminalId}`, {
  sessionId: awaiting.sessionId,
  clientName: awaiting.clientName,
  status: 'discarded',
  baseRevision: awaiting.baseRevision,
  createdAt: awaiting.createdAt,
  operationCount: awaiting.operationCount,
  proposal: null,
});
assert.equal((await loadExternalProposal(legacyTerminalId))?.status, 'cancelled');
await reloaded.reject();
assert.equal((await loadExternalProposal(projectId))?.status, 'rejected');

const staleProjectId = `${projectId}-stale`;
const staleRecord = structuredClone(persistedDraft);
await saveExternalProposal(staleProjectId, staleRecord);
const changed = makeDraft(base);
changed.commands.setAspect(1080, 1080, 'contain');
const staleRecords: StoredExternalProposal[] = [];
const staleRuntime = new ExternalBridgeRuntime(
  staleProjectId,
  'stale-editor',
  () => ({ ...context(changed), getProjectId: () => staleProjectId }),
  (snapshot) => snapshots.push(snapshot),
  { ...persistence, saveExternalProposal: async (_id, record) => { staleRecords.push(record); } },
);
await staleRuntime.hydrate(staleRecord);
assert.equal(staleRecords.at(-1)?.status, 'stale');
assert.equal(snapshots.at(-1)?.stale, true);

const malformedProjectId = `${projectId}-malformed`;
await kvSet(`external-proposal:${malformedProjectId}`, {
  ...persistedDraft,
  draftCheckpoint: { ...persistedDraft.draftCheckpoint, draftDoc: { version: 999 } },
});
const malformed = await loadExternalProposal(malformedProjectId);
assert.equal(malformed?.status, 'stale', 'malformed drafting data fails closed as terminal stale');
assert.equal(malformed?.draftCheckpoint, undefined);

// A reload that meets a project which moved on in an unrelated way rebases the
// draft instead of discarding the agent's work.
{
  const rebaseProjectId = `${projectId}-rebase`;
  const rebaseLive = makeDraft(base);
  const rebaseContext = (draft: DraftEngine): AgentContext => ({
    ...context(draft), getProjectId: () => rebaseProjectId,
  });
  const before = new ExternalBridgeRuntime(
    rebaseProjectId, 'rebase-before', () => rebaseContext(rebaseLive), () => undefined, persistence,
  );
  const beforeBinding = { projectId: rebaseProjectId, editorInstanceId: 'rebase-before', baseRevision: revisionOf(rebaseLive.getDoc()) };
  const rebaseSessionId = sessionId(await before.execute('begin_edit_session', {}, beforeBinding));
  await before.execute('set_aspect_ratio', { editSessionId: rebaseSessionId, ratio: '1:1' }, beforeBinding);
  const stored = await loadExternalProposal(rebaseProjectId);
  assert(stored);
  await before.disconnect();
  await loadRecoveredAgentSession(rebaseProjectId, () => true);
  rebaseLive.commands.renameTimeline(base.activeTimelineId, 'Independent rename');
  const after = new ExternalBridgeRuntime(
    rebaseProjectId, 'rebase-after', () => rebaseContext(rebaseLive), () => undefined, persistence,
  );
  await after.hydrate(stored);
  const afterBinding = { projectId: rebaseProjectId, editorInstanceId: 'rebase-after', baseRevision: revisionOf(rebaseLive.getDoc()) };
  const resumed = await after.execute('recover_edit_session', { editSessionId: rebaseSessionId, action: 'resume' }, afterBinding);
  assert(resumed && typeof resumed === 'object' && 'status' in resumed);
  assert.equal(resumed.status, 'drafting', 'a reloaded draft rebases onto a changed project');
  assert.equal((await loadExternalProposal(rebaseProjectId))?.draftCheckpoint?.baseRevision,
    revisionOf(rebaseLive.getDoc()), 'the rebased checkpoint is persisted');
  assert.equal((await loadExternalProposal(rebaseProjectId))?.draftCheckpoint?.draftDoc.timelines[0]?.name,
    'Independent rename');
  await after.disconnect();
}

// A changed checkpoint must never treat the user's new canvas as its original input.
{
  const draft = makeDraft(base);
  const id = projectId + '-canvas-conflict';
  const editor = (name: string) => new ExternalBridgeRuntime(
    id, name, () => ({ ...context(draft), getProjectId: () => id }), () => undefined, persistence,
  );
  const before = editor('canvas-before');
  const editSessionId = sessionId(await before.execute('begin_edit_session', { approvalMode: 'auto' }, before.binding()));
  await setRatio(before, before.binding(), editSessionId, '9:16');
  await before.disconnect();
  const stored = await loadExternalProposal(id);
  assert.ok(stored?.draftCheckpoint);
  draft.commands.setAspect(1080, 1080, 'contain');
  const live = draft.getDoc();
  const after = editor('canvas-after');
  await after.hydrate(stored);
  assert.equal((await loadExternalProposal(id))?.status, 'stale');
  assert.equal(draft.getDoc(), live, 'restoring an automatic draft must keep the manual canvas');
  await after.disconnect();
}

// Capture the original target before reload. The live tab is not a substitute
// for the timeline against which the recorded operations were produced.
{
  const id = projectId + '-switch-reload';
  const draft = makeDraft(twoTimelines);
  const editor = (name: string) => new ExternalBridgeRuntime(
    id, name, () => ({ ...context(draft), getProjectId: () => id }), () => undefined, persistence,
  );
  const before = editor('before');
  const editSessionId = sessionId(await before.execute('begin_edit_session', {}, before.binding()));
  await setRatio(before, before.binding(), editSessionId, '1:1');
  await before.disconnect();
  const stored = await loadExternalProposal(id);
  assert.ok(stored?.draftCheckpoint);
  assert.equal(stored.draftCheckpoint.baseTimelineId, twoTimelines.activeTimelineId);
  draft.commands.switchTimeline(another.id);
  const snapshot = draft.getDoc();
  const after = editor('after');
  await after.hydrate(stored);
  assert.equal((await loadExternalProposal(id))?.status, 'stale');
  assert.equal(draft.getDoc(), snapshot);
  await after.disconnect();
}

// Partial approval must not run implicit edits in a different timeline.
{
  const id = projectId + '-subset';
  const draft = makeDraft(twoTimelines);
  const runtime = new ExternalBridgeRuntime(
    id, 'subset', () => ({ ...context(draft), getProjectId: () => id }), () => undefined, persistence,
  );
  const editSessionId = sessionId(await runtime.execute('begin_edit_session', {}, runtime.binding()));
  await runtime.execute('manage_timelines', { editSessionId, action: 'switch', timelineId: another.id }, runtime.binding());
  await setRatio(runtime, runtime.binding(), editSessionId, '1:1');
  await runtime.execute('review_edit_session', { editSessionId }, runtime.binding());
  await assert.rejects(runtime.apply(new Set([1])), /前置步骤/);
  assert.equal(draft.getDoc(), twoTimelines);
  assert.equal((await loadExternalProposal(id))?.status, 'awaiting_review');
  await runtime.apply(new Set([0, 1]));
  assert.equal(draft.getDoc().timelines[0]!.width, twoTimelines.timelines[0]!.width);
  assert.equal(draft.getDoc().timelines[1]!.width, 1080);
  await runtime.disconnect();
}

// The second operation cannot move a copy which the user declined to create.
{
  const id = projectId + '-partial-move';
  const initial = docFromTimeline({ ...INITIAL, items: [{
    id: 'source', name: 'Clip', kind: 'solid', startFrame: 0, durationInFrames: 30, track: 'V1',
  }] });
  const draft = makeDraft(initial);
  const runtime = new ExternalBridgeRuntime(
    id, 'partial-move', () => ({ ...context(draft), getProjectId: () => id }), () => undefined, persistence,
  );
  const editSessionId = sessionId(await runtime.execute('begin_edit_session', {}, runtime.binding()));
  await runtime.execute('duplicate_item', { editSessionId, itemId: 'source' }, runtime.binding());
  const copy = (await loadExternalProposal(id))?.draftCheckpoint?.draftDoc.timelines[0]!.items.find(item => item.id !== 'source');
  assert.ok(copy);
  await runtime.execute('move_item', { editSessionId, itemId: copy.id, startFrame: 300 }, runtime.binding());
  await runtime.execute('review_edit_session', { editSessionId }, runtime.binding());
  await assert.rejects(runtime.apply(new Set([1])), /前置步骤/);
  assert.equal(draft.getDoc(), initial);
  assert.equal((await loadExternalProposal(id))?.status, 'awaiting_review');
  await runtime.apply(new Set([0, 1]));
  assert.equal(draft.getState().items.find(item => item.id === copy.id)?.startFrame, 300);
  assert.equal((await loadExternalProposal(id))?.appliedOperationCount, 2);
  await runtime.disconnect();
}

// Recovery after the proposal was saved but before manual or automatic
// approval must not require the vanished shot evidence to be replayed.
for (const approvalMode of ['manual', 'auto'] as const) {
  const id = projectId + '-review-' + approvalMode;
  const callbacks: typeof snapshots = [];
  const editor = (name: string) => new ExternalBridgeRuntime(
    id, name, () => ({ ...context(live), getProjectId: () => id }), snapshot => callbacks.push(snapshot), persistence,
  );
  const before = editor('before');
  const editSessionId = sessionId(await before.execute('begin_edit_session', { approvalMode }, before.binding()));
  const stored = await loadExternalProposal(id);
  assert.ok(stored?.agentRunId);
  await before.disconnect();
  const reviewed = reviewExternalEditSession({
    ...createExternalEditSession(base), id: editSessionId, approvalMode,
    operations: structuredClone(aspectDraft.operations), operationCount: 1,
  });
  const op = reviewed.proposal!.options[0]!.operations[0]!;
  op.actions = [{ type: 'tl.broll', plan: { task: 'expired', project: id } } as never];
  reviewed.proposal!.baseDoc = base;
  reviewed.proposal!.agentRunId = stored.agentRunId;
  const pending = storedExternalSession({ ...reviewed, baseRevision: revisionOf(base) });
  await saveExternalProposal(id, pending);
  const restored = editor('after');
  await restored.hydrate(await loadExternalProposal(id));
  assert.ok(callbacks.at(-1)?.proposal, 'the old proposal remains inspectable');
  assert.equal(callbacks.at(-1)?.stale, true);
  const info = await restored.execute('get_edit_session', { editSessionId }, restored.binding()) as Record<string, unknown>;
  assert.equal(info.stale, true);
  assert.match(String(info.warning), /配片/);
  assert.equal(info.approvalLocation, undefined);
  await assert.rejects(restored.apply(new Set([0]), true), /配片/);
  await restored.reject();
  assert.equal((await loadExternalProposal(id))?.status, 'rejected');
  await restored.disconnect();
}

// Reloaded B-roll work retains its identity, but the in-memory instructions
// and shot evidence are no longer available. It cannot become a general draft.
for (const approvalMode of ['manual', 'auto']) {
  const id = projectId + '-broll-' + approvalMode;
  const editor = (name: string) => new ExternalBridgeRuntime(
    id, name, () => ({ ...context(live), getProjectId: () => id }), () => undefined, persistence,
  );
  const before = editor('before');
  const request = '为口播配片，只配第4–7秒';
  const editSessionId = sessionId(await before.execute('begin_edit_session',
    { __clientRequest: request, approvalMode }, before.binding()));
  await before.disconnect();
  const stored = await loadExternalProposal(id);
  assert.ok(stored?.draftCheckpoint);
  assert.equal(stored.draftCheckpoint.brollRestricted, true);
  assert.ok(!JSON.stringify(stored.draftCheckpoint).includes(request), 'do not persist the user instruction');
  const after = editor('after');
  await after.hydrate(stored);
  const details = await after.execute('get_edit_session', { editSessionId }, after.binding()) as Record<string, unknown>;
  assert.equal(details.stale, true);
  assert.match(String(details.warning), /配片/);
  await assert.rejects(after.execute('recover_edit_session',
    { editSessionId, action: 'resume', approvalMode }, after.binding()), /配片/);
  await assert.rejects(after.execute('begin_edit_session',
    { reuseExisting: true, approvalMode }, after.binding()), /配片|already active/);
  await assert.rejects(setRatio(after, after.binding(), editSessionId, '1:1'), /配片/);
  await assert.rejects(after.execute('review_edit_session', { editSessionId }, after.binding()), /配片/);
  assert.equal((await loadExternalProposal(id))?.operationCount, 0);
  await after.execute('discard_edit_session', { editSessionId }, after.binding());
  assert.equal((await loadExternalProposal(id))?.status, 'cancelled');
  const fresh = sessionId(await after.execute('begin_edit_session', { approvalMode }, after.binding()));
  assert.notEqual(fresh, editSessionId);
  await setRatio(after, after.binding(), fresh, '1:1');
  assert.equal((await loadExternalProposal(id))?.operationCount, 1);
  await after.disconnect();
}

await reloaded.disconnect();
await staleRuntime.disconnect();

// The editor can close between claiming a draft lease and installing it.
// A detached runtime must release that lease without reviving the old tab.
for (const stage of ['drafting', 'review', 'save-failure', 'save-disconnect'] as const) {
  const id = projectId + '-hydrate-' + stage;
  const local = makeDraft(base);
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const visible: boolean[] = [];
  const editor = (instance: string) => new ExternalBridgeRuntime(id, instance,
    () => ({ ...context(local), getProjectId: () => id }), snapshot => visible.push(!!snapshot.proposal),
    { ...persistence, saveExternalProposal: async (_, record) => {
      if (instance === 'interrupted' && stage.startsWith('save')) {
        reached.resolve();
        await gate.promise;
        if (stage === 'save-failure') throw Error('checkpoint failed');
      }
      await saveExternalProposal(id, record);
    } });
  const old = editor('old');
  const editSessionId = sessionId(await old.execute('begin_edit_session', {}, old.binding()));
  await setRatio(old, old.binding(), editSessionId, '9:16');
  if (stage === 'review') await old.execute('review_edit_session', { editSessionId }, old.binding());
  await old.disconnect();
  const pending = await loadExternalProposal(id);
  assert.ok(pending?.agentRunId);
  visible.length = 0;
  if (stage.startsWith('save')) local.commands.setAspect(1440, 1440, 'contain');
  const resume = ExternalSessionRunLedger.resume;
  const interrupted = editor('interrupted');
  try {
    ExternalSessionRunLedger.resume = async (...args) => {
      const run = await resume.apply(ExternalSessionRunLedger, args);
      if (args[0] === id && !stage.startsWith('save')) { reached.resolve(); await gate.promise; }
      return run;
    };
    const loading = interrupted.hydrate(pending);
    await reached.promise;
    if (stage !== 'save-failure') await interrupted.disconnect();
    gate.resolve();
    await assert.rejects(loading, stage === 'save-failure' ? /checkpoint failed/ : /editor|cancelled/i);
    assert.deepEqual(visible, [], 'no stale publication');
    assert.deepEqual(await interrupted.execute('list_edit_sessions', {}, interrupted.binding()), []);
    const run = (await loadAgentRuntimeSidecar(id)).runs.find(run => run.runId === pending.agentRunId);
    assert.ok(run && !run.ownerInstanceId, 'a failed restore cannot keep a run lease');
  } finally {
    gate.resolve();
    ExternalSessionRunLedger.resume = resume;
    await interrupted.disconnect();
  }
  const next = editor('new');
  await next.hydrate(await loadExternalProposal(id));
  assert.equal(visible.at(-1), stage === 'review');
  await next.disconnect();
}
resetAgentRuntimeStoreMemory();
