import assert from 'node:assert/strict';
import './external-edit-session-publication.verify-support';
import { makeDraft } from '../editor/store';
import { activeTimeline } from '../editor/types';
import { ExternalBridgeRuntime } from './external-bridge-runtime';
import {
  ExternalEditSessionOutcomeError,
} from './external-edit-session';
import {
  base,
  reviewed,
  reviewedWithRun,
  sessionStatus,
} from './external-edit-session-core.verify';
import { runtimeBinding } from './external-edit-session-runtime.verify';
const deferredApplyLive = makeDraft(base);
for (const stage of ['draft', 'review', 'disconnect'] as const) {
  const projectId = 'checkpoint-' + stage;
  const live = makeDraft(base);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let durable = '';
  let visible = false;
  const runtime = new ExternalBridgeRuntime(projectId, 'editor', () => ({
    commands: live.commands, getState: live.getState, getDoc: live.getDoc,
    getCreativeMode: () => null, templates: [], audio: [], getProjectId: () => projectId,
  }), snapshot => { visible = !!snapshot.proposal; }, {
    saveProject: async () => { throw Error('unexpected save'); },
    saveAutomaticVersion: async () => null,
    saveExternalProposal: async (_, stored) => {
      durable = stored.status;
      if (stored.operationCount && stored.status === (stage === 'draft' ? 'drafting' : 'awaiting_review')) {
        started.resolve();
        await release.promise;
      }
    },
  });
  const call = (name: string, args: Record<string, unknown>) => runtime.execute(name, args, runtime.binding());
  const begun = await call('begin_edit_session', {}) as { editSessionId: string };
  const args = { editSessionId: begun.editSessionId };
  const draft = call('set_aspect_ratio', { ...args, ratio: '1:1' });
  if (stage !== 'draft') await draft;
  const writing = stage === 'draft' ? draft : call('review_edit_session', args);
  await started.promise;
  if (stage === 'disconnect') {
    await runtime.disconnect();
    release.resolve();
    await assert.rejects(writing, ExternalEditSessionOutcomeError);
    assert.equal(visible, false);
    continue;
  }
  await assert.rejects(call('discard_edit_session', args), /处理中/);
  release.resolve();
  await writing;
  await call('discard_edit_session', args);
  assert.equal(durable, 'cancelled');
  assert.equal(sessionStatus(await call('get_edit_session', args)), 'cancelled');
  assert.equal(visible, false);
  await call('begin_edit_session', {});
  await runtime.disconnect();
}
for (const stage of ['version', 'document', 'closing', 'publication', 'reject', 'retry'] as const) {
  const projectId = 'external-approval-' + stage;
  const live = makeDraft(base);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const statuses: string[] = [];
  let writes = 0;
  const runtime = new ExternalBridgeRuntime(projectId, 'editor', () => ({
    commands: live.commands, getState: live.getState, getDoc: live.getDoc,
    getCreativeMode: () => null, templates: [], audio: [], getProjectId: () => projectId,
  }), () => undefined, {
    saveAutomaticVersion: async () => {
      if (stage === 'version') { started.resolve(); await release.promise; }
      return null;
    },
    saveProject: async () => {
      writes++;
      if (stage === 'document' || stage === 'closing' || (stage === 'retry' && writes === 1)) {
        started.resolve();
        await release.promise;
      }
      if (stage === 'retry' && writes === 1) {
        return { projectId, revision: writes, epoch: 1, status: 'failed', saved: false, indexUpdated: false };
      }
      return { projectId, revision: writes, epoch: 1, status: 'saved', saved: true, indexUpdated: true };
    },
    saveExternalProposal: async (_id, stored) => {
      if (stage === 'reject' && stored.status === 'rejected') { started.resolve(); await release.promise; }
      if (stage === 'publication' && stored.status === 'applied') {
        started.resolve();
        await release.promise;
        throw Error('terminal write failed');
      }
      statuses.push(stored.status);
    },
  });
  await runtime.hydrate(await reviewedWithRun(projectId));
  if (stage === 'reject') {
    const rejecting = runtime.reject();
    await started.promise;
    await assert.rejects(runtime.apply(new Set([0])), /处理中/);
    release.resolve();
    await rejecting;
    assert.deepEqual(statuses, ['rejected']);
    assert.equal(writes, 0);
    assert.equal(activeTimeline(live.getDoc()).width, 1920);
    continue;
  }
  const applying = runtime.apply(new Set([0]));
  await started.promise;
  if (stage === 'document' || stage === 'retry') {
    await assert.rejects(runtime.reject(), /处理中/);
    await assert.rejects(runtime.apply(new Set([0])), /处理中/);
    await assert.rejects(runtime.execute('discard_edit_session', { editSessionId: reviewed.id }, runtime.binding()), /处理中/);
  } else {
    await runtime.disconnect();
    live.commands.setAspect(1440, 1440, 'contain');
  }
  release.resolve();
  if (stage === 'document' || stage === 'retry') {
    if (stage === 'retry') {
      await assert.rejects(applying, /could not be saved/);
      assert.equal(activeTimeline(live.getDoc()).width, 1920);
      await runtime.apply(new Set([0]));
    } else await applying;
    assert.deepEqual(statuses, ['applied']);
    assert.equal(activeTimeline(live.getDoc()).width, 1080);
  } else {
    await assert.rejects(applying, ExternalEditSessionOutcomeError);
    assert.deepEqual(statuses, []);
    assert.equal(writes, stage === 'version' ? 0 : 1, 'disconnected editor must not save or roll back a reopened project');
    assert.equal(activeTimeline(live.getDoc()).width, 1440);
  }
}
let deferredCommit: typeof base | null = null;
const deferredApplyRuntime = new ExternalBridgeRuntime(
  'runtime-project',
  'runtime-editor',
  () => ({
    commands: {
      ...deferredApplyLive.commands,
      applyDoc: (doc: typeof base) => {
        deferredCommit = doc;
      },
    },
    getState: deferredApplyLive.getState,
    getDoc: deferredApplyLive.getDoc,
    getCreativeMode: () => null,
    templates: [],
    audio: [],
    getProjectId: () => 'runtime-project',
  }),
  () => undefined,
  {
    saveProject: async () => ({
      projectId: 'runtime-project',
      revision: 1,
      epoch: 1,
      status: 'saved',
      saved: true,
      indexUpdated: true,
    }),
    saveAutomaticVersion: async () => null,
    saveExternalProposal: async () => undefined,
  },
);
await deferredApplyRuntime.hydrate(await reviewedWithRun('runtime-project'));
await deferredApplyRuntime.apply(new Set([0]));
assert(deferredCommit, 'the UI command receives the committed document');
deferredApplyLive.commands.applyDoc(deferredCommit);
const deferredApplyInfo = await deferredApplyRuntime.execute(
  'get_edit_session',
  { editSessionId: reviewed.id },
  runtimeBinding,
);
assert.equal(
  sessionStatus(deferredApplyInfo),
  'applied',
  'terminal reads survive a React-style deferred project state update',
);

const warningLive = makeDraft(base);
let warningSaveCount = 0;
const warningRuntime = new ExternalBridgeRuntime(
  'runtime-project',
  'runtime-editor',
  () => ({
    commands: warningLive.commands,
    getState: warningLive.getState,
    getDoc: warningLive.getDoc,
    getCreativeMode: () => null,
    templates: [],
    audio: [],
    getProjectId: () => 'runtime-project',
  }),
  () => undefined,
  {
    saveProject: async (projectId) => {
      warningSaveCount += 1;
      return {
        projectId,
        revision: warningSaveCount,
        epoch: 1,
        status: 'saved',
        saved: true,
        indexUpdated: false,
      };
    },
    saveAutomaticVersion: async () => null,
    saveExternalProposal: async () => undefined,
  },
);
await warningRuntime.hydrate(await reviewedWithRun('runtime-project'));
await warningRuntime.apply(new Set([0]));
assert.equal(warningSaveCount, 1, 'a successful document commit is applied exactly once');
assert.equal(activeTimeline(warningLive.getDoc()).width, 1080);
const warningInfo = await warningRuntime.execute(
  'get_edit_session',
  { editSessionId: reviewed.id },
  runtimeBinding,
);
assert.equal(sessionStatus(warningInfo), 'applied');
assert(warningInfo && typeof warningInfo === 'object' && 'warning' in warningInfo);
assert.equal(
  warningInfo.warning,
  'The edit was applied, but the project list timestamp could not be updated.',
);
const repeatedWarningInfo = await warningRuntime.execute(
  'get_edit_session',
  { editSessionId: reviewed.id },
  runtimeBinding,
);
assert.equal(sessionStatus(repeatedWarningInfo), 'applied');
assert.equal(warningSaveCount, 1, 'repeated terminal queries never replay the committed edit');

const failedSaveLive = makeDraft(base);
let failedSaveCount = 0;
const failedSaveRuntime = new ExternalBridgeRuntime(
  'runtime-project',
  'runtime-editor',
  () => ({
    commands: failedSaveLive.commands,
    getState: failedSaveLive.getState,
    getDoc: failedSaveLive.getDoc,
    getCreativeMode: () => null,
    templates: [],
    audio: [],
    getProjectId: () => 'runtime-project',
  }),
  () => undefined,
  {
    saveProject: async (projectId) => {
      failedSaveCount += 1;
      return {
        projectId,
        revision: failedSaveCount,
        epoch: 1,
        status: 'failed',
        saved: false,
        indexUpdated: false,
        error: new Error('project save failed'),
      };
    },
    saveAutomaticVersion: async () => null,
    saveExternalProposal: async () => undefined,
  },
);
await failedSaveRuntime.hydrate(await reviewedWithRun('runtime-project'));
await assert.rejects(
  failedSaveRuntime.apply(new Set([0])),
  (error: unknown) => (
    error instanceof ExternalEditSessionOutcomeError
    && error.outcome === 'failed'
  ),
);
assert.equal(failedSaveCount, 1);
assert.equal(
  activeTimeline(failedSaveLive.getDoc()).width,
  1920,
  'a failed document commit never reaches applyDoc',
);
const failedSaveInfo = await failedSaveRuntime.execute(
  'get_edit_session',
  { editSessionId: reviewed.id },
  runtimeBinding,
);
assert.equal(sessionStatus(failedSaveInfo), 'awaiting_review');

let signalTerminalPublication!: () => void;
let releaseTerminalPublication!: () => void;
const terminalPublicationStarted = new Promise<void>((resolve) => {
  signalTerminalPublication = resolve;
});
const terminalPublicationGate = new Promise<void>((resolve) => {
  releaseTerminalPublication = resolve;
});
const committedRaceLive = makeDraft(base);
const committedRaceRuntime = new ExternalBridgeRuntime(
  'committed-race-project',
  'committed-race-editor',
  () => ({
    commands: committedRaceLive.commands,
    getState: committedRaceLive.getState,
    getDoc: committedRaceLive.getDoc,
    getCreativeMode: () => null,
    templates: [],
    audio: [],
    getProjectId: () => 'committed-race-project',
  }),
  () => undefined,
  {
    saveProject: async (projectId) => ({
      projectId,
      revision: 1,
      epoch: 1,
      status: 'saved',
      saved: true,
      indexUpdated: true,
    }),
    saveAutomaticVersion: async () => null,
    saveExternalProposal: async (_projectId, stored) => {
      if (stored.status === 'applied') {
        signalTerminalPublication();
        await terminalPublicationGate;
      }
    },
  },
);
await committedRaceRuntime.hydrate(await reviewedWithRun('committed-race-project'));
const committedRaceAbort = new AbortController();
const committedRaceApply = committedRaceRuntime.apply(
  new Set([0]),
  false,
  true,
  committedRaceAbort.signal,
);
await terminalPublicationStarted;
assert.equal(
  activeTimeline(committedRaceLive.getDoc()).width,
  1080,
  'the live EditorCommands transaction commits before terminal proposal publication',
);
committedRaceLive.commands.setAspect(1440, 1440, 'contain');
committedRaceAbort.abort('transport disposed after terminal publication started');
releaseTerminalPublication();
await committedRaceApply;
assert.equal(
  activeTimeline(committedRaceLive.getDoc()).width,
  1440,
  'a user edit during terminal publication remains newer than the applied proposal',
);

const concurrentLive = makeDraft(base);
const concurrentlySavedDocs: Array<typeof base> = [];
const concurrentProposalStatuses: string[] = [];
let concurrentStalePublished = false;
const concurrentApplyRuntime = new ExternalBridgeRuntime(
  'concurrent-apply-project',
  'concurrent-apply-editor',
  () => ({
    commands: concurrentLive.commands,
    getState: concurrentLive.getState,
    getDoc: concurrentLive.getDoc,
    getCreativeMode: () => null,
    templates: [],
    audio: [],
    getProjectId: () => 'concurrent-apply-project',
  }),
  (snapshot) => {
    if (snapshot.stale) concurrentStalePublished = true;
  },
  {
    saveProject: async (projectId, doc) => {
      concurrentlySavedDocs.push(structuredClone(doc));
      if (concurrentlySavedDocs.length === 1) {
        concurrentLive.commands.setAspect(1440, 1440, 'contain');
      }
      return {
        projectId,
        revision: concurrentlySavedDocs.length,
        epoch: 1,
        status: 'saved',
        saved: true,
        indexUpdated: true,
      };
    },
    saveAutomaticVersion: async () => null,
    saveExternalProposal: async (_projectId, stored) => {
      concurrentProposalStatuses.push(stored.status);
    },
  },
);
await concurrentApplyRuntime.hydrate(await reviewedWithRun('concurrent-apply-project'));
await concurrentApplyRuntime.apply(new Set([0]));
assert.equal(concurrentlySavedDocs.length, 2);
assert.equal(activeTimeline(concurrentlySavedDocs[1]!).width, 1440);
assert.equal(activeTimeline(concurrentLive.getDoc()).width, 1440);
assert.equal(concurrentStalePublished, true);
assert.equal(
  concurrentProposalStatuses.includes('applied'),
  false,
  'a concurrent live edit is restored and leaves the proposal pending before terminal publication',
);
