import assert from 'node:assert/strict';
import type { StoredExternalProposal } from '../persist/externalProposalStore';
import { loadAgentRuntimeSidecar } from '../persist/agentRuntimeStore';
import { makeDraft } from '../editor/store';
import { activeTimeline } from '../editor/types';
import { ExternalBridgeRuntime } from './external-bridge-runtime';
import { revisionOf } from './external-edit-session';
import { agentRunId, base, sessionStatus } from './external-edit-session-core.verify';

for (const scenario of ['auto', 'manual', 'before', 'unknown', 'unknown-auto', 'different', 'other-session', 'other-proposal', 'rejected'] as const) {
  const proposalIdProject = 'proposal-id-project-' + scenario;
  const automatic = scenario === 'auto' || scenario === 'unknown-auto';
  const proposalIdLive = makeDraft(base);
  const controller = new AbortController();
  const writes: number[] = [];
  let durable: StoredExternalProposal | undefined;
  let reads = 0;
  const proposalIdRuntime = new ExternalBridgeRuntime(
    proposalIdProject,
    'proposal-id-editor',
    () => ({
      commands: proposalIdLive.commands,
      getState: proposalIdLive.getState,
      getDoc: proposalIdLive.getDoc,
      getCreativeMode: () => null,
      templates: [],
      audio: [],
      getProjectId: () => proposalIdProject,
    }),
    () => undefined,
    {
      saveProject: async (projectId, doc) => ({
        projectId,
        revision: writes.push(activeTimeline(doc).width),
        epoch: 1,
        status: 'saved',
        saved: true,
        indexUpdated: true,
      }),
      saveAutomaticVersion: async () => null,
      saveExternalProposal: async (_project, stored) => {
        if (stored.status !== 'applied') { durable = stored; return; }
        if (scenario !== 'before') durable = structuredClone(stored);
        if (scenario === 'different') durable = { ...stored, appliedOperationCount: 0 };
        if (scenario === 'other-session') durable = { ...stored, sessionId: 'other-session', status: 'awaiting_review' };
        if (scenario === 'other-proposal') durable = { ...stored, proposal: { ...stored.proposal!, id: 'other-proposal' } };
        if (scenario === 'rejected') durable = { ...stored, status: 'rejected' };
        if (scenario === 'unknown-auto') controller.abort('lost reply during cancellation');
        throw Error('lost terminal reply');
      },
      readExternalProposal: async (project) => {
        assert.equal(project, proposalIdProject);
        reads++;
        if (scenario.startsWith('unknown')) throw Error('unavailable');
        return durable ?? null;
      },
    },
  );
  const proposalIdBinding = {
    projectId: proposalIdProject,
    editorInstanceId: 'proposal-id-editor',
    baseRevision: revisionOf(base),
  };
  const proposalIdBegin = await proposalIdRuntime.execute(
    'begin_edit_session',
    { approvalMode: automatic ? 'auto' : 'manual' },
    proposalIdBinding,
  );
  const proposalIdSession = String(
    proposalIdBegin && typeof proposalIdBegin === 'object' && 'editSessionId' in proposalIdBegin
      ? proposalIdBegin.editSessionId
      : '',
  );
  const proposalRunId = agentRunId(proposalIdBegin);
  await proposalIdRuntime.execute('set_aspect_ratio', {
    editSessionId: proposalIdSession,
    ratio: '9:16',
  }, proposalIdBinding);
  const review = proposalIdRuntime.execute('review_edit_session', { editSessionId: proposalIdSession }, proposalIdBinding, controller.signal);
  if (!automatic) await review;
  const applying = automatic ? review : proposalIdRuntime.apply(new Set([0]));
  if (scenario === 'before') {
    await assert.rejects(applying, /remains pending/);
    assert.deepEqual(writes, [1080, 1920]);
    assert.equal(activeTimeline(proposalIdLive.getDoc()).width, 1920);
    await proposalIdRuntime.reject();
    continue;
  }
  if (scenario !== 'auto' && scenario !== 'manual') {
    await assert.rejects(applying, /核实/);
    await assert.rejects(proposalIdRuntime.apply(new Set([0]), true), /核实/);
    await assert.rejects(proposalIdRuntime.reject(), /核实/);
    const binding = proposalIdRuntime.binding();
    const args = { editSessionId: proposalIdSession };
    const check = { ...durable };
    await assert.rejects(proposalIdRuntime.execute('discard_edit_session', args, binding), /核实/);
    await assert.rejects(proposalIdRuntime.execute('recover_edit_session', { ...args, action: 'discard' }, binding), /核实/);
    await proposalIdRuntime.discardOwnerSessions([proposalIdSession]);
    assert.deepEqual(durable, check);
    const pending = await proposalIdRuntime.execute('get_edit_session', args, binding) as Record<string, unknown>;
    assert.equal(sessionStatus(pending), 'awaiting_review');
    assert.match(String(pending.warning), /核实/);
    assert.equal(pending.approvalLocation, undefined, 'an uncertain commit cannot be approved again');
    assert.deepEqual(writes, [1080]);
    await proposalIdRuntime.disconnect();
    if (scenario.startsWith('unknown')) {
      await proposalIdRuntime.hydrate(durable ?? null);
      const recovered = await proposalIdRuntime.execute('get_edit_session', args, proposalIdRuntime.binding()) as Record<string, unknown>;
      assert.equal(sessionStatus(recovered), 'applied');
      assert.doesNotMatch(String(recovered.warning), /核实/);
    }
    continue;
  }
  await applying;
  assert.equal(reads, 1);
  assert.deepEqual(writes, [1080]);
  assert.equal(activeTimeline(proposalIdLive.getDoc()).width, 1080);
  await proposalIdRuntime.apply(new Set([0]), true);
  assert.deepEqual(writes, [1080]);
  const proposalRun = (await loadAgentRuntimeSidecar(proposalIdProject)).runs
    .find((run) => run.runId === proposalRunId);
  assert(proposalRun);
  const proposalEvents = proposalRun.events.filter((event) => event.proposalId);
  assert.deepEqual(
    proposalEvents.map((event) => event.type),
    ['proposal_created', 'proposal_applied'],
  );
  assert.equal(proposalEvents[0]?.proposalId, proposalEvents[1]?.proposalId);
  assert.notEqual(
    proposalEvents[0]?.proposalId,
    proposalRunId,
    'connected proposal ledger events use Proposal.id rather than runId/agentRunId',
  );
}
