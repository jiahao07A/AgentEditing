import { CURRENT_PROJECT_VERSION } from '../../shared/project-version';
import assert from 'node:assert/strict';
import { emptyBins } from '../../shared/shared-bins';
import { authorize, taskFor, revoke } from './broll/task';
import { projectReduce } from '../editor/reduce';
import { makeDraft } from '../editor/store';
import { editCaptions } from './tools/captions-actions';
import { applyWordOverrides, resolveCaptionProjection } from '../captions/resolve';
import {
  parseProposal,
  parseStoredProposalRecord,
} from '../persist/proposalStore';
import type { ProjectDoc, Timeline } from '../editor/types';
import { canRollbackAgentChange, rollbackAgentChange, type AgentChangeSession } from './changeLog';
import { buildOperation, buildProposal, compactOperations, replayProposalSelection, type Proposal } from './proposal';
import {
  applySelectedProposal,
  replaceStaleProposal,
  rejectPendingProposal,
  type ProposalPersistence,
} from './useAgentProposalActions';
import {
  commitPersistentOperations,
  finalizeRunSession,
  landProposedOperations,
  createPendingProposal,
  statusAfterMaxToolTurns,
  type AgentTurn,
} from './useAgentRun';
import type { AgentHookState } from './useAgentState';
import { cleanupAgentHydration } from './useAgentPersistence';
import type { ProjectSaveResult } from '../persist/projectStoreCoordinators';

const denoise = (src: string | null) => buildOperation(
  'isolate_voice',
  { itemId: 'clip-1' },
  [{ type: 'setItemDenoise', id: 'clip-1', denoisedSrc: src, strength: 10 }],
);

const compacted = compactOperations([
  denoise('/voice-a.m4a'),
  denoise(null),
  denoise('/voice-b.m4a'),
  denoise(null),
]);
assert.equal(compacted.length, 1);
assert.equal(compacted[0].callCount, 4);
assert.equal(compacted[0].actions.length, 4);
assert.equal(compacted[0].action, '人声隔离');
assert.equal(compacted[0].impact, '4 处改动');

const distinctArguments = compactOperations([
  buildOperation('edit_captions', { itemId: 'clip-1', text: 'First' }, [{ type: 'setItemDenoise', id: 'clip-1', denoisedSrc: '/first.m4a', strength: 10 }]),
  buildOperation('edit_captions', { text: 'Second', itemId: 'clip-1' }, [{ type: 'setItemDenoise', id: 'clip-1', denoisedSrc: '/second.m4a', strength: 10 }]),
]);
assert.equal(distinctArguments.length, 2, 'different edits to one target must remain separately reviewable');

const reorderedArguments = compactOperations([
  buildOperation('edit_captions', { itemId: 'clip-1', text: 'Same' }, [{ type: 'setItemDenoise', id: 'clip-1', denoisedSrc: '/first.m4a', strength: 10 }]),
  buildOperation('edit_captions', { text: 'Same', itemId: 'clip-1' }, [{ type: 'setItemDenoise', id: 'clip-1', denoisedSrc: '/second.m4a', strength: 10 }]),
]);
assert.equal(reorderedArguments.length, 1, 'argument key order must not prevent duplicate compaction');

const separated = compactOperations([
  denoise('/voice-a.m4a'),
  buildOperation('move_item', { itemId: 'clip-1' }, [{ type: 'move', id: 'clip-1', startFrame: 10 }]),
  denoise(null),
]);
assert.equal(separated.length, 3);

const timeline = {
  id: 'tl-1',
  name: 'Timeline',
  order: 0,
  fps: 30,
  width: 1920,
  height: 1080,
  items: [],
  selectedId: null,
} as Timeline;
const doc: ProjectDoc = {
  version: CURRENT_PROJECT_VERSION,
  assets: [],
  mediaFolders: [],
  timelines: [timeline],
  activeTimelineId: timeline.id,
};

// edit_captions stores a full style/word map in the patch. A later edit
// cannot reintroduce an unchecked change or overwrite a newer manual one.
{
  const captions = { enabled: true, template: 'plain' as const, pacing: 'phrase' as const,
    words: [{ start: 0, end: 450, text: 'hello' }, { start: 450, end: 900, text: 'world' }] };
  const track = { kind: 'caption' as const, captions };
  const base = { ...doc, timelines: [{ ...timeline, captions, trackOrder: ['title'], tracks: { title: track } }] };
  const draft = makeDraft(base);
  const ctx = { commands: draft.commands, getState: draft.getState, getDoc: draft.getDoc,
    templates: [], audio: [], getCreativeMode: () => null };
  const operations = [];
  for (const json of [{ color: '#ff0000' }, { weight: 700 }]) {
    const args = { action: 'style', json };
    assert.equal((await editCaptions(args, ctx)).ok, true);
    operations.push(buildOperation('edit_captions', args, draft.takeActions()));
  }
  const style = buildProposal(operations, '', base, draft.getState());
  assert.equal(style.options[0].operations.length, 2);
  assert.throws(() => replayProposalSelection(style, new Set([1]), base), /前置步骤/);
  assert.deepEqual(replayProposalSelection(style, new Set([0, 1]), structuredClone(base)).result, draft.getDoc());
  const changed = projectReduce(base, { type: 'updateCaptions', track: 'title', patch: { styleOverride: { color: '#abc' } } });
  assert.throws(() => replayProposalSelection(style, new Set([0]), changed), /前置步骤/);
  const locked = projectReduce(base, { type: 'track.update', track: 'title', patch: { locked: true } });
  assert.throws(() => replayProposalSelection(style, new Set([0]), locked), /前置步骤/);
  const other = projectReduce(base, { type: 'updateCaptions', track: 'title', patch: { pacing: 'word' } });
  assert.equal(replayProposalSelection(style, new Set([0]), other).result.timelines[0]!.captions?.pacing, 'word');
  const patch = (text: string) => buildOperation('edit_captions', { text }, [
    { type: 'updateCaptions', track: 'title', patch: { wordOverrides: { 1: { text } } } },
  ]);
  const words = buildProposal([patch('someone')], '', base, draft.getState());
  const reread = projectReduce(base, { type: 'updateCaptions', track: 'title', patch: {
    words: [{ start: 0, end: 450, text: 'hello' }, { start: 450, end: 900, text: 'another' }],
  } });
  assert.throws(() => replayProposalSelection(words, new Set([0]), reread), /前置步骤/);
  const overwrite = buildProposal([patch('first'), patch('second')], '', base, draft.getState());
  assert.throws(() => replayProposalSelection(overwrite, new Set([1]), base), /前置步骤/);
  const full = buildProposal([buildOperation('edit_captions', {}, [
    { type: 'setCaptions', track: 'title', captions: { ...captions, enabled: false } },
  ])], '', base, draft.getState());
  assert.throws(() => replayProposalSelection(full, new Set([0]), changed), /前置步骤/);
}

// A reviewed word override names the draft's transcript generation. Replaying
// the preceding transcription must keep that identity, including after reload.
{
  const clip = { id: 'voice', name: 'voice', kind: 'audio' as const, src: '/voice.wav', track: 'A1',
    startFrame: 0, durationInFrames: 30 };
  const captions = { enabled: true, template: 'plain' as const, pacing: 'phrase' as const, sourceItemId: clip.id };
  const base = { ...doc, timelines: [{ ...timeline, items: [clip], captions,
    tracks: { C1: { kind: 'caption' as const, captions }, A1: { kind: 'audio' as const } } }] };
  const draft = makeDraft(base);
  const words = [{ start: 0, end: 450, text: 'hello' }, { start: 450, end: 900, text: 'world' }];
  draft.commands.setItemTranscript(clip.id, words);
  const asr = buildOperation('transcribe_track', {}, draft.takeActions());
  const args = { action: 'display_text', json: { overrides: [{ wordIndex: 1, text: 'everyone' }] } };
  const ctx = { commands: draft.commands, getState: draft.getState, getDoc: draft.getDoc,
    templates: [], audio: [], getCreativeMode: () => null };
  assert.equal((await editCaptions(args, ctx)).ok, true);
  const change = buildOperation('edit_captions', args, draft.takeActions());
  const proposal = buildProposal([asr, change], '', base, draft.getState());
  const replayed = replayProposalSelection(JSON.parse(JSON.stringify(proposal)), new Set([0, 1]), base).result;
  const scene = replayed.timelines[0]!;
  const projection = resolveCaptionProjection(scene.captions!, scene.items, scene.fps);
  const shown = applyWordOverrides(projection.words, projection.indices, scene.captions!.wordOverrides, projection.wordRefs);
  assert.equal(shown.words[1]!.text, 'everyone', 'approval lost the reviewed display text');
  assert.equal(scene.items[0]!.transcript![1]!.text, 'world');
  assert.throws(() => replayProposalSelection(proposal, new Set([1]), base), /前置步骤/);
  const refreshed = makeDraft(replayed);
  refreshed.commands.setItemTranscript(clip.id, words);
  assert.notEqual(refreshed.getState().items[0]!.transcriptGenerationId, scene.items[0]!.transcriptGenerationId);
}

function saveResult(saved: boolean): ProjectSaveResult {
  return {
    projectId: 'proposal-persistence-verify',
    revision: 1,
    epoch: 1,
    status: saved ? 'saved' : 'failed',
    saved,
    indexUpdated: saved,
  };
}
function proposalPersistence(
  order: string[],
  overrides: Partial<ProposalPersistence> = {},
): ProposalPersistence {
  return {
    saveVersion: async () => { order.push('version'); return null; },
    saveDoc: async () => { order.push('save'); return saveResult(true); },
    markApplying: async () => { order.push('applying'); },
    settle: async (_projectId, _proposal, outcome) => { order.push(`settle-${outcome}`); },
    clear: async () => { order.push('durable-clear'); },
    ...overrides,
  };
}


function proposalState(
  proposal: Proposal,
  order: string[],
  errors: string[],
  initial = doc,
): AgentHookState {
  let currentDoc = initial;
  const state = {
    proposalRef: { current: proposal },
    applyingProposalRef: { current: false },
    hydrationEpochRef: { current: 1 },
    ctxRef: {
      current: {
        getDoc: () => currentDoc,
        commands: {
          applyDoc: (next: ProjectDoc) => {
            order.push('apply');
            currentDoc = next;
          },
        },
      },
    },
    setProposalStale: () => undefined,
    setMessages: (update: (current: Array<{ role: string; text: string }>) => Array<{ role: string; text: string }>) => {
      errors.push(...update([]).filter((message) => message.role === 'error').map((message) => message.text));
    },
    setChangeLog: () => undefined,
    llmRef: { current: [] },
    refreshEstimatedContextUsage: () => undefined,
    setProposal: (next: Proposal | null) => { if (next === null) order.push('clear'); },
  };
  return state as unknown as AgentHookState;
}

// The canvas command is relative to the tab selected by the previous operation.
// Unchecking that operation must not silently edit the user's original tab.
{
  const target = { ...timeline, id: 'alternate', name: 'Alternate', order: 1 };
  const base = { ...doc, timelines: [timeline, target] };
  const draft = makeDraft(base);
  draft.commands.switchTimeline(target.id);
  const switchTab = buildOperation('manage_timelines', { action: 'switch', timelineId: target.id }, draft.takeActions());
  draft.commands.setAspect(1080, 1080, 'contain');
  const resize = buildOperation('set_aspect_ratio', { ratio: '1:1' }, draft.takeActions());
  const proposal = buildProposal([switchTab, resize], 'Resize alternate tab', base, draft.getState());
  const order: string[] = [], errors: string[] = [];
  const state = proposalState(proposal, order, errors, base);
  await applySelectedProposal(state, 'proposal-persistence-verify', new Set([1]), proposalPersistence(order));
  assert.deepEqual(order, [], 'omitting the target switch must not write to the active tab');
  assert.match(errors[0] ?? '', /前置步骤/);
  await applySelectedProposal(state, 'proposal-persistence-verify', new Set([0, 1]), proposalPersistence(order));
  assert.equal(state.ctxRef.current.getDoc().timelines[0]!.width, 1920);
  assert.equal(state.ctxRef.current.getDoc().timelines[1]!.width, 1080);
  const rename = buildOperation('manage_timelines', { action: 'update' },
    [{ type: 'tl.rename', id: target.id, name: 'Renamed' }]);
  const independent = buildProposal([switchTab, rename], '', base, draft.getState());
  const renamed = replayProposalSelection(independent, new Set([1]), base).result;
  assert.equal(renamed.activeTimelineId, timeline.id);
  assert.equal(renamed.timelines[1]!.name, 'Renamed', 'an explicit target needs no tab switch');
  const newTab = buildOperation('manage_timelines', { action: 'create' },
    [{ type: 'tl.create', timeline: target, activate: false }]);
  const missing = buildProposal([newTab, rename], '', doc, draft.getState());
  assert.throws(() => replayProposalSelection(missing, new Set([1]), doc), /前置步骤/);
  const switched = { ...base, activeTimelineId: target.id };
  const batch = buildOperation('edit_item', {}, [{ type: 'batch', actions: [
    { type: 'setCanvas', width: 500, height: 500 }, { type: 'tl.switch', id: target.id },
  ] }]);
  assert.throws(() => replayProposalSelection(buildProposal([batch], '', base, draft.getState()),
    new Set([0]), switched), /时间线/);
  assert.throws(() => replayProposalSelection(proposal, new Set(), base), /选择/);
}

{
  const draft = makeDraft(doc);
  draft.commands.setAspect(1080, 1080, 'contain');
  const resize = buildOperation('set_aspect_ratio', {}, draft.takeActions());
  const snapshot = { ...draft.getDoc(), mediaFolders: [{ id: 'new', name: 'Agent' }] };
  draft.commands.applyDoc(snapshot);
  const replaceDoc = buildOperation('edit_item', {}, draft.takeActions());
  const proposal = buildProposal([resize, replaceDoc], 'dependent snapshot', doc, draft.getState());
  const manual = { ...doc, mediaFolders: [{ id: 'existing', name: 'Manual' }] };
  assert.throws(() => replayProposalSelection(proposal, new Set([1]), doc), /前置步骤/);
  assert.throws(() => replayProposalSelection(proposal, new Set([0, 1]), manual), /前置步骤/);
  assert.deepEqual(replayProposalSelection(proposal, new Set([0, 1]), structuredClone(doc)).result, snapshot);
  const base = { ...doc, timelines: [{ ...timeline, items: [{
    id: 'source', name: 'Clip', kind: 'solid' as const, startFrame: 0, durationInFrames: 30, track: 'V1',
  }] }] };
  const edit = makeDraft(base);
  edit.commands.duplicateItem('source');
  const duplicate = buildOperation('duplicate_item', {}, edit.takeActions());
  edit.commands.moveItem(edit.getState().items.find(item => item.id !== 'source')!.id, { startFrame: 300 });
  const move = buildOperation('move_item', {}, edit.takeActions());
  const followup = buildProposal([duplicate, move], 'move duplicate', base, edit.getState());
  assert.throws(() => replayProposalSelection(followup, new Set([1]), base), /前置步骤/);
  assert.equal(replayProposalSelection(followup, new Set([0, 1]), base).result.timelines[0]!.items[1]!.startFrame, 300);
  const copy = edit.getState().items.find(item => item.id !== 'source')!;
  for (const mutation of [
    () => edit.commands.setItemFade(copy.id, { fadeInFrames: 10 }),
    () => edit.commands.setItemVolume(copy.id, 0.4),
    () => edit.commands.updateItemProps(copy.id, { label: 'Changed' }),
  ]) {
    mutation();
    const change = buildOperation('edit_item', {}, edit.takeActions());
    assert.equal(change.actions.length, 1);
    const proposal = buildProposal([duplicate, change], 'edit duplicate', base, edit.getState());
    assert.throws(() => replayProposalSelection(proposal, new Set([1]), base), /前置步骤/, change.actions[0]!.type);
    assert.equal(replayProposalSelection(proposal, new Set([0, 1]), base).result.timelines[0]!.items.length, 2);
  }
}

// Pool relationships remain valid even when the user approves only a subset.
{
  const asset = { id: 'photo', kind: 'image' as const, src: '/photo.png', name: 'Photo', durationInFrames: 60 };
  const base = { ...doc, assets: [asset] };
  const draft = makeDraft(base);
  const parent = draft.commands.createMediaFolder('旅行');
  const createParent = buildOperation('manage_media_pool', { name: '旅行' }, draft.takeActions());
  const child = draft.commands.createMediaFolder('街景', parent);
  const createChild = buildOperation('manage_media_pool', { name: '街景' }, draft.takeActions());
  draft.commands.moveMediaAssets([asset.id], child);
  const move = buildOperation('manage_media_pool', { action: 'move_assets' }, draft.takeActions());
  const proposal = buildProposal([createParent, createChild, move], '', base, draft.getState());
  assert.throws(() => replayProposalSelection(proposal, new Set([1, 2]), base), /前置步骤/);
  assert.throws(() => replayProposalSelection(proposal, new Set([0, 2]), base), /前置步骤/);
  const approved = replayProposalSelection(proposal, new Set([0, 1, 2]), base).result;
  assert.deepEqual(approved, draft.getDoc());
  const more = { ...asset, id: 'more' };
  const moveBoth = buildOperation('manage_media_pool', { action: 'move_assets' }, [
    { type: 'pool.moveAssets', ids: [asset.id, more.id], folderId: parent },
  ]);
  const all = buildProposal([createParent, moveBoth], '', { ...base, assets: [asset, more] }, draft.getState());
  assert.throws(() => replayProposalSelection(all, new Set([0, 1]), base), /前置步骤/);
}

async function verifyProposalPersistenceFence(): Promise<void> {
  const operation = buildOperation(
    'rename_timeline',
    { timelineId: timeline.id, name: 'Renamed' },
    [{ type: 'tl.rename', id: timeline.id, name: 'Renamed' }],
  );
  const proposal = buildProposal(
    [operation], 'Rename timeline', doc, { fps: 30, items: [] } as never,
  );
  const order: string[] = [];
  const errors: string[] = [];
  const state = proposalState(proposal, order, errors);
  const persistence = proposalPersistence(order);
  await applySelectedProposal(state, 'proposal-persistence-verify', new Set([0]), persistence);
  assert.deepEqual(
    order,
    ['version', 'applying', 'save', 'apply', 'clear', 'settle-applied', 'durable-clear'],
  );
  assert.deepEqual(errors, []);

  const failedOrder: string[] = [];
  const failedErrors: string[] = [];
  const failedState = proposalState(proposal, failedOrder, failedErrors);
  await applySelectedProposal(
    failedState,
    'proposal-persistence-verify',
    new Set([0]),
    proposalPersistence(failedOrder, { saveDoc: async () => saveResult(false) }),
  );
  assert.equal(failedOrder.includes('apply'), false);
  assert.match(failedErrors[0] ?? '', /提案未应用/);
}
async function verifyApprovalDuringConcurrentEdits(): Promise<void> {
  const project = 'proposal-persistence-verify';
  const proposal = buildProposal(
    [buildOperation('rename_timeline', { name: 'Approved' }, [{ type: 'tl.rename', id: timeline.id, name: 'Approved' }])],
    'Approved', doc, { fps: 30, items: [] } as never,
  );
  const otherDoc = { ...doc, timelines: [{ ...timeline, name: 'Other project' }] };
  for (const phase of ['unmount', 'save', 'settle', 'settle-error', 'switch-at-settle'] as const) {
    const order: string[] = [];
    const errors: string[] = [];
    const state = proposalState(proposal, order, errors);
    const scope = Symbol('mounted project');
    Object.assign(state, {
      hydrationScopeRef: { current: scope },
      runningRef: { current: false },
      abortRef: { current: null },
    });
    let sessions: AgentChangeSession[] = [];
    state.setChangeLog = (update) => {
      sessions = typeof update === 'function' ? update(sessions) : update;
    };
    state.ctxRef.current.getProjectId = () => project;
    const switchProject = () => {
      state.ctxRef.current = { ...state.ctxRef.current, getProjectId: () => 'other', getDoc: () => otherDoc,
        commands: { ...state.ctxRef.current.commands, applyDoc: () => assert.fail('modified another project') } };
      state.hydrationEpochRef.current++;
    };
    const writes: ProjectDoc[] = [];
    let imported: ProjectDoc | undefined;
    await applySelectedProposal(state, project, new Set([0]), proposalPersistence(order, {
      saveDoc: async (id, next) => {
        assert.equal(id, project);
        writes.push(next);
        if (phase === 'unmount') {
          order.push('unmount');
          cleanupAgentHydration(state, project, scope, async () => {});
        } else if (phase === 'save') switchProject();
        else await rejectPendingProposal(state, project, proposalPersistence(order));
        return saveResult(true);
      },
      settle: async (_id, _proposal, outcome) => {
        assert.equal(outcome, 'applied');
        assert.equal(state.ctxRef.current.getDoc().timelines[0]?.name, 'Approved');
        assert.equal(sessions.length, 1, 'a saved proposal has one rollback record before settlement');
        assert.equal(rollbackAgentChange(sessions[0]!, state.ctxRef.current.getDoc())?.timelines[0]?.name, timeline.name);
        if (phase === 'switch-at-settle') {
          switchProject();
          throw Error('lost acknowledgement');
        }
        imported = { ...state.ctxRef.current.getDoc(), assets: [{ id: 'imported' } as ProjectDoc['assets'][number]] };
        state.ctxRef.current.commands.applyDoc(imported);
        if (phase === 'settle-error') throw Error('lost acknowledgement');
      },
    }));
    assert.equal(writes.length, 1, 'a project switch must not copy the new project into the old one');
    assert.equal(state.ctxRef.current.getDoc(), phase === 'unmount' ? doc : imported ?? otherDoc);
    assert.equal(state.applyingProposalRef.current, false);
    if (imported) assert.equal(canRollbackAgentChange(sessions[0]!, imported), false, 'undo must protect later imports');
    assert.equal(order.includes('settle-rejected'), false);
    if (phase === 'settle-error') assert.match(errors[0] ?? '', /已保存到工程/);
    else assert.deepEqual(errors, []);
    assert.equal(order.includes('durable-clear'), phase === 'settle');
    if (phase === 'save') assert.deepEqual(order, ['version', 'applying']);
    if (phase === 'unmount') assert.deepEqual(order, ['version', 'applying', 'unmount']);
  }
}

async function verifyStaleProposalBeforeWrite(): Promise<void> {
  const proposal = buildProposal(
    [buildOperation('rename_timeline', { name: 'Stale' }, [{ type: 'tl.rename', id: timeline.id, name: 'Stale' }])],
    'Stale proposal', doc, { fps: 30, items: [] } as never,
  );
  const order: string[] = [];
  const errors: string[] = [];
  const state = proposalState(proposal, order, errors);
  const newerDoc = { ...doc, timelines: [{ ...timeline, width: 1440 }] };
  await applySelectedProposal(state, 'proposal-stage-race-verify', new Set([0]), proposalPersistence(order, {
    markApplying: async () => { state.ctxRef.current.commands.applyDoc(newerDoc); },
  }));
  assert.equal(order.includes('save'), false, 'an edit made while staging must not be overwritten by a stale snapshot');
  assert.equal(state.ctxRef.current.getDoc(), newerDoc);
  assert.ok(order.includes('settle-stale'));
  assert.equal(state.applyingProposalRef.current, false);
}

async function verifyConcurrentRestoreFailureFence(): Promise<void> {
  const proposal = buildProposal(
    [buildOperation(
      'rename_timeline',
      { timelineId: timeline.id, name: 'Concurrent' },
      [{ type: 'tl.rename', id: timeline.id, name: 'Concurrent' }],
    )],
    'Concurrent proposal', doc, { fps: 30, items: [] } as never,
  );
  const order: string[] = [];
  const errors: string[] = [];
  const state = proposalState(proposal, order, errors);
  const newerDoc: ProjectDoc = {
    ...doc,
    timelines: [{ ...timeline, width: 1440, height: 1440 }],
  };
  let saves = 0;
  await applySelectedProposal(
    state,
    'proposal-concurrent-restore-verify',
    new Set([0]),
    proposalPersistence(order, {
      saveDoc: async () => {
        saves += 1;
        order.push(`save-${saves}`);
        if (saves === 1) state.ctxRef.current.commands.applyDoc(newerDoc);
        return saveResult(saves === 1);
      },
    }),
  );
  assert.equal(saves, 2, 'the newer live document is offered to durable persistence');
  assert.equal(state.ctxRef.current.getDoc(), newerDoc, 'failed recovery never overwrites the newer live document');
  assert.equal(order.filter((entry) => entry === 'apply').length, 1);
  assert.equal(order.some((entry) => entry.startsWith('settle-')), false);
  assert.equal(order.includes('durable-clear'), false, 'the applying recovery record remains durable');
  assert.match(errors[0] ?? '', /提案未应用/);
}

async function verifyCommittedRecoveryFence(): Promise<void> {
  const proposal = buildProposal(
    [buildOperation(
      'rename_timeline',
      { timelineId: timeline.id, name: 'Recovered' },
      [{ type: 'tl.rename', id: timeline.id, name: 'Recovered' }],
    )],
    'Recovered proposal', doc, { fps: 30, items: [] } as never,
  );
  const quotaOrder: string[] = [];
  const quotaErrors: string[] = [];
  await applySelectedProposal(
    proposalState(proposal, quotaOrder, quotaErrors),
    'proposal-persistence-verify',
    new Set([0]),
    proposalPersistence(quotaOrder, {
      markApplying: async () => { quotaOrder.push('applying'); throw new Error('quota'); },
    }),
  );
  assert.equal(quotaOrder.includes('save'), false);
  assert.equal(quotaOrder.includes('apply'), false);
  assert.match(quotaErrors[0] ?? '', /提案未应用/);

  const crashOrder: string[] = [];
  const crashErrors: string[] = [];
  await applySelectedProposal(
    proposalState(proposal, crashOrder, crashErrors),
    'proposal-persistence-verify',
    new Set([0]),
    proposalPersistence(crashOrder, {
      settle: async () => { crashOrder.push('settle-applied'); throw new Error('crash'); },
    }),
  );
  assert.equal(crashOrder.includes('apply'), true, 'a saved document remains applied if settlement cleanup fails');
  assert.equal(crashOrder.includes('durable-clear'), false, 'the applying recovery record remains durable');
  assert.match(crashErrors[0] ?? '', /已保存到工程/);
}

async function verifyProposalOwnershipFence(): Promise<void> {
  const proposal = buildProposal(
    [buildOperation(
      'rename_timeline',
      { timelineId: timeline.id, name: 'Owned' },
      [{ type: 'tl.rename', id: timeline.id, name: 'Owned' }],
    )],
    'Ownership', doc, { fps: 30, items: [] } as never,
  );
  const unowned = { ...proposal, agentRunId: 'missing-run' };
  const applyOrder: string[] = [];
  const applyErrors: string[] = [];
  await applySelectedProposal(
    proposalState(unowned, applyOrder, applyErrors), 'proposal-persistence-verify', new Set([0]),
  );
  assert.equal(applyOrder.includes('apply'), false);
  assert.match(applyErrors[0] ?? '', /运行权限/);
  const rejectOrder: string[] = [];
  const rejectErrors: string[] = [];
  await rejectPendingProposal(
    proposalState(unowned, rejectOrder, rejectErrors),
    'proposal-persistence-verify',
    proposalPersistence(rejectOrder, {
      // The rejection itself succeeds; only the follow-up cleanup fails.
      // The user-facing warning must still say the proposal was rejected.
      clear: async () => {
        rejectOrder.push('durable-clear');
        throw new Error('cleanup failure');
      },
    }),
  );
  assert.equal(rejectOrder.includes('clear'), true);
  assert.match(rejectErrors[0] ?? '', /已拒绝/);
}

function persistentTurn(order: string[], controller = new AbortController()): AgentTurn {
  let currentDoc = doc;
  const turn = {
    state: {
      llmProviderRef: { current: '' },
      ctxRef: {
        current: {
          getDoc: () => currentDoc,
          commands: {
            applyDoc: (next: ProjectDoc) => {
              order.push('apply');
              currentDoc = next;
            },
          },
        },
      },
      setMessages: () => undefined,
      setChangeLog: () => undefined,
    },
    projectId: 'proposal-persistence-verify',
    persistentSnapshot: Promise.resolve(),
    persistentSaveError: undefined,
    persistentBeforeDoc: doc,
    persistentOps: [buildOperation(
      'rename_timeline',
      { timelineId: timeline.id, name: 'Persistent' },
      [{ type: 'tl.rename', id: timeline.id, name: 'Persistent' }],
    )],
    draftInvalidated: false,
    abortController: controller,
    assistantText: 'rename',
    completionStatus: 'completed',
  };
  return turn as unknown as AgentTurn;
}

async function verifyPersistentAutoApplyFence(): Promise<void> {
  const switchedOrder: string[] = [];
  const turn = persistentTurn(switchedOrder);
  const switched = await commitPersistentOperations(turn, async () => {
    switchedOrder.push('save');
    turn.state.ctxRef.current = { ...turn.state.ctxRef.current, getProjectId: () => 'other',
      getDoc: () => ({ ...doc, assets: [] }) };
    return saveResult(true);
  });
  assert.equal(switched, false);
  assert.deepEqual(switchedOrder, ['save'], 'auto apply must stop before restoring or replaying another project');

  const successOrder: string[] = [];
  const success = await commitPersistentOperations(persistentTurn(successOrder), async () => {
    successOrder.push('save');
    return saveResult(true);
  });
  assert.equal(success, true);
  assert.deepEqual(successOrder, ['save', 'apply']);

  const failedOrder: string[] = [];
  const failed = await commitPersistentOperations(persistentTurn(failedOrder), async () => {
    failedOrder.push('save');
    return saveResult(false);
  });
  assert.equal(failed, false);
  assert.deepEqual(failedOrder, ['save']);

  const stoppedOrder: string[] = [];
  const controller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let saves = 0;
  const stopped = commitPersistentOperations(persistentTurn(stoppedOrder, controller), async () => {
    saves += 1;
    stoppedOrder.push(`save-${saves}`);
    if (saves === 1) {
      entered.resolve();
      await release.promise;
    }
    return saveResult(true);
  });
  await entered.promise;
  controller.abort();
  release.resolve();
  assert.equal(await stopped, false);
  assert.equal(stoppedOrder.includes('apply'), false);
  assert.equal(saves, 2, 'an abort during persistence restores the pre-change project document');
}

async function verifyBrollReplacement(): Promise<void> {
  const project = 'stale-broll-verify';
  const request = '只用共享夹「街景」配片，第0–3秒，先看草案。';
  const base = { ...doc, timelines: [{ ...timeline, items: [
    { id: 'voice', kind: 'solid', track: 'V1', startFrame: 0, durationInFrames: 120, name: '口播' },
  ] as Timeline['items'] }] };
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({});
  try {
    const task = await authorize({
      project, from: 0, to: 90, external: false, use: 'project', ids: [], auto: false,
      excluded: [], excludedSources: [], propose: true, whole: false, images: false,
    }, base, emptyBins(), { id: 'old-run', external: false, live: () => base, request });
    task.sealed = true;
    task.shots.push({ plan: {} } as typeof task.shots[number]);
    const previous: Proposal = {
      ...buildProposal([denoise(null)], '配片', base, { fps: 30, items: [] } as never),
      id: undefined, agentRunId: task.owner,
    };
    previous.options[0].operations[0].actions = [{ type: 'tl.broll', plan: {} } as never];
    const order: string[] = [];
    const errors: string[] = [];
    const state = proposalState(previous, order, errors);
    const sent: string[] = [];
    const send = async (text: string) => {
      assert.equal(taskFor(project), undefined, 'old sealed draft must be released before running search_media');
      sent.push(text);
    };
    await replaceStaleProposal(state, project, send, proposalPersistence(order, {
      settle: async () => { throw Error('offline'); },
    }));
    assert.equal(taskFor(project), task, 'failed settlement keeps the recoverable draft');
    assert.equal(sent.length, 0);
    await replaceStaleProposal(state, project, send, proposalPersistence(order));
    assert.equal(task.aborted, true);
    assert.equal(sent.length, 1);
    assert.ok(sent[0]?.includes(request), 'send the original user scope to the next run');
    assert.deepEqual(order, ['settle-reproposed', 'durable-clear', 'clear']);
    await replaceStaleProposal(proposalState(previous, [], errors), project, send, proposalPersistence([]));
    assert.equal(sent.length, 1, 'a recovered proposal with no original scope must not trigger generic edits');
  } finally {
    globalThis.fetch = previousFetch;
    revoke(project);
  }
}

async function verifyPendingProposalDurabilityFence(): Promise<void> {
  let exposed = false;
  let recorded = false;
  const turn = {
    state: {
      setProposalStale: () => undefined,
      setProposal: () => { exposed = true; },
    },
    projectId: 'proposal-persistence-verify',
    runId: 'run-pending-write',
    ops: [buildOperation(
      'rename_timeline',
      { timelineId: timeline.id, name: 'Pending' },
      [{ type: 'tl.rename', id: timeline.id, name: 'Pending' }],
    )],
    assistantText: 'Pending',
    proposalBaseDoc: doc,
    draft: makeDraft(doc),
    recorder: {
      runId: 'run-pending-write',
      recordProposal: async () => { recorded = true; },
    },
    abortController: new AbortController(),
    completionStatus: 'completed',
    draftInvalidated: false,
  } as unknown as AgentTurn;
  await assert.rejects(
    () => createPendingProposal(turn, async () => { throw new Error('quota'); }),
    /quota/,
  );
  assert.equal(turn.completionStatus, 'completed');
  assert.equal(recorded, false);
  assert.equal(exposed, false);
}

const linked = parseProposal(buildProposal(
  [denoise('/voice-linked.m4a')],
  'Linked proposal',
  doc,
  { fps: 30, items: [] } as never,
  'run-proposal-1',
));
assert.equal(linked?.agentRunId, 'run-proposal-1', 'durable run linkage must survive proposal parsing');
assert.ok(linked?.id, 'built-in proposals have a stable durable event identity');
assert.notEqual(linked?.id, linked?.agentRunId, 'proposal identity remains distinct from the owning run');
const { agentRunId: _omitted, id: _legacyId, ...legacyRaw } = linked!;
assert.equal(parseProposal(legacyRaw)?.agentRunId, undefined, 'legacy proposals without linkage or id remain valid');
assert.equal(parseProposal({ ...linked, agentRunId: 42 }), null, 'malformed run linkage is rejected');
assert.equal(parseProposal({ ...linked, id: 42 }), null, 'malformed proposal identity is rejected');
const applyingRecord = parseStoredProposalRecord({
  version: 1,
  phase: 'applying',
  proposal: linked,
  application: { resultDoc: doc, operationCount: 1, startedAt: 1 },
});
assert.equal(applyingRecord?.phase, 'applying');
assert.equal(applyingRecord?.application?.operationCount, 1);
const settledRecord = parseStoredProposalRecord({
  ...applyingRecord,
  phase: 'settled',
  settlement: { outcome: 'applied', settledAt: 2 },
});
assert.equal(settledRecord?.phase, 'settled');
assert.equal(settledRecord?.settlement.outcome, 'applied');
assert.throws(
  () => parseStoredProposalRecord({ version: 2, phase: 'prepared', proposal: linked }),
  /Unsupported proposal store version/,
  'future proposal records are preserved and rejected rather than downgraded',
);
assert.equal(statusAfterMaxToolTurns('awaiting_user'), 'completed');
assert.equal(statusAfterMaxToolTurns('completed'), 'completed');
assert.equal(projectReduce(doc, { type: 'tl.switch', id: timeline.id }), doc);

// Pool imports land per tool call, on whatever the project is at that moment.
async function verifyPersistentLandingFence(): Promise<void> {
  const asset = (id: string) => ({ id, name: `${id}.mp4`, kind: 'video' as const, durationInFrames: 30, src: `/media/uploads/${id}.mp4` });
  const importOp = (id: string) => buildOperation('download_media', { url: id }, [{ type: 'addAsset', asset: asset(id) }]);
  function landingTurn(startDoc: ProjectDoc, ops: ReturnType<typeof importOp>[], order: string[]) {
    let currentDoc = startDoc;
    let changeLog: AgentChangeSession[] = [];
    const turn = {
      state: {
        llmProviderRef: { current: '' },
        ctxRef: {
          current: {
            getDoc: () => currentDoc,
            commands: { applyDoc: (next: ProjectDoc) => { order.push('apply'); currentDoc = next; } },
          },
        },
        setMessages: () => undefined,
        setChangeLog: (update: (current: AgentChangeSession[]) => AgentChangeSession[]) => { changeLog = update(changeLog); },
      },
      projectId: 'proposal-persistence-verify',
      persistentSnapshot: Promise.resolve(),
      persistentSaveError: undefined,
      persistentBeforeDoc: startDoc,
      runSessionId: null,
      persistentOps: ops,
      draftInvalidated: false,
      abortController: new AbortController(),
      assistantText: '',
      completionStatus: 'completed',
    };
    return {
      turn: turn as unknown as AgentTurn,
      doc: () => currentDoc,
      edit: (next: ProjectDoc) => { currentDoc = next; },
      changeLog: () => changeLog,
    };
  }

  // An import already in the pool (a resumed run replaying its landings) touches nothing.
  {
    const order: string[] = [];
    const present = landingTurn({ ...doc, assets: [asset('a')] }, [importOp('a')], order);
    assert.equal(await commitPersistentOperations(present.turn, async () => { order.push('save'); return saveResult(true); }), true);
    assert.deepEqual(order, [], 'nothing to save or apply');
    assert.equal(present.turn.persistentOps.length, 0, 'the landed ops are cleared');
  }

  // The user renames the timeline while the import is being saved: the saved copy lacks that
  // edit, so the live document is put back and the import replayed on top of it. Both survive.
  {
    const order: string[] = [];
    const moving = landingTurn(doc, [importOp('a')], order);
    let saves = 0;
    const committed = await commitPersistentOperations(moving.turn, async (_projectId, saved) => {
      saves += 1;
      order.push(`save-${saves}:${saved.timelines[0]?.name}/${saved.assets.map((item) => item.id).join(',') || '-'}`);
      if (saves === 1) moving.edit({ ...moving.doc(), timelines: [{ ...timeline, name: 'Renamed' }] });
      return saveResult(true);
    });
    assert.equal(committed, true);
    assert.deepEqual(order, [
      'save-1:Timeline/a',
      'save-2:Renamed/-',
      'save-3:Renamed/a',
      'apply',
    ], 'the user edit is restored, then the import is replayed on top');
    assert.equal(moving.doc().timelines[0]?.name, 'Renamed');
    assert.deepEqual(moving.doc().assets.map((item) => item.id), ['a']);
  }

  // Two landings in one run share one change-log row; the second extends the first.
  {
    const order: string[] = [];
    const twice = landingTurn(doc, [importOp('a')], order);
    const persist = async () => { order.push('save'); return saveResult(true); };
    assert.equal(await commitPersistentOperations(twice.turn, persist), true);
    assert.equal(twice.changeLog().length, 1);
    const firstId = twice.changeLog()[0]?.id;
    assert.ok(firstId);
    assert.equal(twice.turn.runSessionId, firstId);
    twice.turn.persistentOps = [importOp('b')];
    assert.equal(await commitPersistentOperations(twice.turn, persist), true);
    assert.equal(twice.changeLog().length, 1, 'still one row');
    assert.equal(twice.changeLog()[0]?.id, firstId);
    assert.deepEqual(twice.changeLog()[0]?.operations.map((operation) => operation.target), [importOp('a').target, importOp('b').target]);
    assert.deepEqual(twice.doc().assets.map((item) => item.id), ['a', 'b']);
    assert.equal(canRollbackAgentChange(twice.changeLog()[0]!, twice.doc()), true, 'the row rolls back from the latest landing');
    assert.equal(rollbackAgentChange(twice.changeLog()[0]!, twice.doc())?.assets.length, 0, 'rolling back removes every landing of the run');
  }
  {
    const mixed = landingTurn(doc, [importOp('a')], []);
    assert.ok(await commitPersistentOperations(mixed.turn, async () => saveResult(true)));
    mixed.edit({ ...mixed.doc(), assets: [...mixed.doc().assets, asset('manual')] });
    mixed.turn.persistentOps = [importOp('b')];
    assert.ok(await commitPersistentOperations(mixed.turn, async () => saveResult(true)));
    const sessions = mixed.changeLog();
    assert.equal(sessions.length, 2, 'a manual pool import splits the automatic rollback history');
    assert.equal(canRollbackAgentChange(sessions[0]!, mixed.doc()), false);
    assert.deepEqual(rollbackAgentChange(sessions[1]!, mixed.doc())?.assets.map(item => item.id), ['a', 'manual']);
  }
}

// Auto-apply: timeline edits land per tool call, share the run's row with pool imports,
// and the run is left with nothing pending for the terminal proposal.
async function verifyLiveEditLandingFence(): Promise<void> {
  const renameOp = (name: string) => buildOperation('rename_timeline', { name }, [{ type: 'tl.rename', id: timeline.id, name }]);
  function liveTurn(startDoc: ProjectDoc, order: string[]) {
    let currentDoc = startDoc;
    let changeLog: AgentChangeSession[] = [];
    const turn = {
      state: {
        llmProviderRef: { current: '' },
        ctxRef: {
          current: {
            getDoc: () => currentDoc,
            commands: { applyDoc: (next: ProjectDoc) => { order.push('apply'); currentDoc = next; } },
          },
        },
        setMessages: () => undefined,
        setChangeLog: (update: (current: AgentChangeSession[]) => AgentChangeSession[]) => { changeLog = update(changeLog); },
      },
      projectId: 'proposal-persistence-verify',
      persistentSnapshot: Promise.resolve(),
      persistentSaveError: undefined,
      persistentBeforeDoc: null,
      proposalBaseDoc: startDoc,
      runSessionId: null,
      liveEdits: true,
      persistentOps: [],
      ops: [] as ReturnType<typeof renameOp>[],
      toolCallCount: 0,
      draftInvalidated: false,
      abortController: new AbortController(),
      assistantText: '',
      completionStatus: 'completed',
    };
    return { turn: turn as unknown as AgentTurn, doc: () => currentDoc, changeLog: () => changeLog,
      edit: (next: ProjectDoc) => { currentDoc = next; } };
  }
  const persistOk = async () => saveResult(true);
  const voice = { id: 'voice', name: 'voice', kind: 'audio' as const, track: 'A1', startFrame: 0,
    durationInFrames: 90, src: '/voice.mp3', volume: 1 };
  const original = { ...doc, timelines: [{ ...timeline, items: [voice] }] };
  const replacement = { ...doc, timelines: [{ ...timeline, items: [{ ...voice, src: '/replacement.mp3' }] }] };
  for (const when of ['before', 'saving']) {
    const order: string[] = [];
    const live = liveTurn(original, order);
    live.turn.ops = [buildOperation('edit_item', { action: 'remove' }, [{ type: 'remove', id: voice.id }])];
    live.turn.toolCallCount = 1;
    if (when === 'before') live.edit(replacement);
    const writes: ProjectDoc[] = [];
    await assert.rejects(landProposedOperations(live.turn, async (_id, saved) => {
      writes.push(saved);
      live.edit(replacement);
      return saveResult(true);
    }), /目标|变化/);
    assert.equal(live.doc(), replacement, 'never delete a replacement with the same clip ID');
    assert.deepEqual(order, []);
    assert.equal(writes.length, when === 'before' ? 0 : 2);
    if (when === 'saving') assert.equal(writes.at(-1), replacement, 'restore the concurrent edit before retry');
    assert.equal(live.changeLog().length, 0);
  }
  for (const failure of ['returned', 'thrown']) {
    const live = liveTurn(original, []);
    const errors: string[] = [];
    live.turn.state.setMessages = update => {
      const messages = typeof update === 'function' ? update([]) : update;
      errors.push(...messages.filter(message => message.role === 'error').map(message => message.text));
    };
    live.turn.ops = [buildOperation('edit_item', { action: 'remove' }, [{ type: 'remove', id: voice.id }])];
    let writes = 0;
    const result = await landProposedOperations(live.turn, async () => {
      if (++writes === 1) {
        live.edit(replacement);
        return saveResult(true);
      }
      if (failure === 'thrown') throw new Error('disk unavailable');
      return saveResult(false);
    });
    assert.equal(result, null);
    assert.equal(writes, 2, 'a failed restore cannot be retried as an ordinary merge');
    assert.equal(live.doc(), replacement);
    assert.equal(live.turn.completionStatus, 'failed');
    assert.equal(live.turn.liveEdits, false);
    assert.match(errors.at(-1)!, /恢复.*存储|存储.*恢复/);
    assert.equal(await landProposedOperations(live.turn, async () => assert.fail('terminal retry')), null);
  }
  {
    const live = liveTurn(original, []);
    const volume = (value: number) => buildOperation('edit_item', { volume: value },
      [{ type: 'setVolume', id: voice.id, volume: value }]);
    live.turn.ops = [volume(0.5)];
    assert.ok(await landProposedOperations(live.turn, persistOk));
    live.edit(projectReduce(live.doc(), { type: 'setFade', id: voice.id, fadeInFrames: 4 }));
    live.turn.ops = [volume(0.7)];
    assert.ok(await landProposedOperations(live.turn, persistOk));
    const sessions = live.changeLog();
    assert.equal(sessions.length, 2, 'a manual fade cannot become part of an Agent rollback');
    assert.equal(canRollbackAgentChange(sessions[0]!, live.doc()), false);
    const restored = rollbackAgentChange(sessions[1]!, live.doc())?.timelines[0]?.items[0];
    assert.equal(restored?.volume, 0.5);
    assert.equal(restored?.fadeInFrames, 4);
    live.turn.assistantText = '已调整音量';
    finalizeRunSession(live.turn);
    assert.ok(live.changeLog().every(row => !row.summary.includes('进行中')));
  }

  // Two tool calls land one after the other; each clears the pending ops and settles its call.
  {
    const order: string[] = [];
    const live = liveTurn(doc, order);
    live.turn.ops = [renameOp('First')]; live.turn.toolCallCount = 1;
    const first = await landProposedOperations(live.turn, persistOk);
    assert.ok(first, 'the first landing returns the landed document');
    assert.equal(live.doc().timelines[0]?.name, 'First');
    assert.equal(live.turn.ops.length, 0, 'landed ops are no longer pending');
    assert.equal(live.turn.toolCallCount, 0, 'the landed call no longer counts as pending');
    assert.equal(live.turn.proposalBaseDoc, first, 'the landed document is the new proposal base');
    live.turn.ops = [renameOp('Second')]; live.turn.toolCallCount = 1;
    assert.ok(await landProposedOperations(live.turn, persistOk));
    assert.equal(live.doc().timelines[0]?.name, 'Second');
    assert.equal(live.changeLog().length, 1, 'both landings share one change-log row');
    assert.deepEqual(live.changeLog()[0]?.operations.map((operation) => operation.target), [renameOp('First').target, renameOp('Second').target]);
    assert.equal(live.changeLog()[0]?.summary, 'Agent 修改（进行中）');
    assert.equal(rollbackAgentChange(live.changeLog()[0]!, live.doc())?.timelines[0]?.name, 'Timeline', 'rollback returns to before the first landing');
    // The finished run names the row after the model's own summary.
    live.turn.assistantText = '已把时间线改名为 Second';
    finalizeRunSession(live.turn);
    assert.equal(live.changeLog()[0]?.summary, '已把时间线改名为 Second');
    finalizeRunSession(live.turn);
    assert.equal(live.changeLog()[0]?.summary, '已把时间线改名为 Second', 'renaming is idempotent');
  }

  // Nothing pending is a no-op; a failed save leaves the ops pending for the terminal proposal.
  {
    const order: string[] = [];
    const idle = liveTurn(doc, order);
    assert.equal(await landProposedOperations(idle.turn, persistOk), null);
    idle.turn.ops = [renameOp('Lost')]; idle.turn.toolCallCount = 1;
    assert.equal(await landProposedOperations(idle.turn, async () => saveResult(false)), null);
    assert.equal(idle.turn.ops.length, 1, 'ops stay pending after a failed save');
    assert.equal(idle.turn.toolCallCount, 1);
    assert.deepEqual(order, [], 'nothing was applied');
  }

  // A pool import and a timeline edit in the same run extend the same row.
  {
    const order: string[] = [];
    const mixed = liveTurn(doc, order);
    const asset = { id: 'clip', name: 'clip.mp4', kind: 'video', src: '/media/uploads/clip.mp4' } as unknown as ProjectDoc['assets'][number];
    mixed.turn.persistentOps = [buildOperation('download_media', { url: 'clip' }, [{ type: 'addAsset', asset }])];
    assert.equal(await commitPersistentOperations(mixed.turn, persistOk), true);
    mixed.turn.ops = [renameOp('With clip')]; mixed.turn.toolCallCount = 1;
    assert.ok(await landProposedOperations(mixed.turn, persistOk));
    assert.equal(mixed.changeLog().length, 1);
    assert.equal(mixed.changeLog()[0]?.operations.length, 2);
    assert.deepEqual(mixed.doc().assets.map((item) => item.id), ['clip']);
    assert.equal(mixed.doc().timelines[0]?.name, 'With clip');
  }
}

await verifyApprovalDuringConcurrentEdits();
await verifyProposalPersistenceFence();
await verifyStaleProposalBeforeWrite();
await verifyConcurrentRestoreFailureFence();
await verifyCommittedRecoveryFence();
await verifyProposalOwnershipFence();
await verifyPersistentAutoApplyFence();
await verifyBrollReplacement();
await verifyPersistentLandingFence();
await verifyLiveEditLandingFence();
await verifyPendingProposalDurabilityFence();
console.log('proposal compaction checks passed');
