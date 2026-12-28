import assert from 'node:assert/strict';
import { ExternalSessionRunLedger, type ExternalToolExecutor } from '../external-run-ledger';
import { validateExternalInvocation } from '../external-tool-schemas';
import type { AgentContext } from '../context';
import type { Timeline } from '../../editor/types';
import { graphicAudioWarning, type ResolveDesktopApi } from '../../../shared/resolve-handoff';
import { agentResolveExport, queryResolveJob } from './resolve-export';
import { executeGenerateCommand } from './generate-tool-handlers';
import { execExportTool } from './export-tools';
import { resolveProgress } from '../../export/resolveHandoff';
import { AgentRunRecorder, startAgentRun } from '../runtime-ledger';
import { loadAgentRuntimeSidecar } from '../../persist/agentRuntimeStore';
import { executeOpenChatCutTool } from '../codex/runtime';
import { DEFAULT_AGENT_SETTINGS } from '../settings/agentSettings';
import { TOOL_SCHEMAS } from '../tools';
import { ExternalBridgeApprovals } from '../external-bridge-approvals';
import type { ExternalEditSession } from '../external-edit-session';

const state: Timeline = { id: 'timeline-a', name: 'A', order: 0, width: 1920, height: 1080, fps: 30, items: [], selectedId: null };
const ctx = {
  getProjectId: () => 'project',
  getDoc: () => ({ timelines: [state, { ...state, id: 'timeline-b' }], activeTimelineId: state.id }),
} as unknown as AgentContext;
const args = { motionGraphicsMode: 'ograf', format: 'xml', nleFormat: 'fcp_xml_resolve' };
let calls = 0;
let picks = 0;
let confirmed = false;
let dismissPicker = false;
let wait = false;
let fail = false;
let retimed = false;
let unsafePath = false;
let issues: string[] = [];
const cancellations = new Map<string, () => void>();
const api: ResolveDesktopApi = {
  async importPackage() { return null; },
  async check() { return { connection: 'ready', sources: 1, designs: 2, fallback: 0, issues,
    warnings: [graphicAudioWarning, 'private-path'], issueCodes: issues.length ? ['media_unavailable'] : [] }; },
  async run(id, request, notify) {
    calls++;
    assert.equal(request.grantId, 'local-grant');
    assert.equal(request.projectId, 'project');
    if (request.direct) {
      notify({ phase: 'prepare', done: 9, total: 9 });
      return { folder: 'private', warnings: [], native: 0, designs: 1, rendered: 3 };
    }
    notify({ phase: 'compile', done: 1, total: 2 });
    if (fail) throw new Error('private-path');
    if (wait) await new Promise<void>((_resolve, reject) => { cancellations.set(id, () => reject(new Error('cancelled'))); });
    if (unsafePath) return { folder: 'private', warnings: ['private-path'], native: 2, rendered: 0, designs: 1,
      assemblyIssue: 'unsupported_ograf_path' };
    if (retimed) return { folder: 'private', warnings: [], native: 2, rendered: 0, designs: 1,
      project: 'private-project', assemblyIssue: 'retime_review' };
    return { folder: 'private-folder', native: 2, designs: 1, rendered: 0, warnings: ['private-path'], assemblyIssue: 'busy' };
  },
  async cancel(id) { cancellations.get(id)?.(); cancellations.delete(id); },
};
Object.assign(globalThis, { window: {
  openChatCutDesktop: {
    platform: 'win32', resolveHandoff: api,
    selectExportDirectory: async () => { picks++; return dismissPicker ? null : { grantId: 'local-grant' }; },
  },
  confirm: () => confirmed,
} });
const originalCheck = api.check;
const stopCheck = new AbortController();
let preflightCancelled = false;
api.check = async (_request, id) => {
  assert.ok(id);
  return new Promise((_resolve, reject) => {
    cancellations.set(id, () => { preflightCancelled = true; reject(new Error('stopped')); });
  });
};
const pendingCheck = agentResolveExport({ ...args, resolveAction: 'check' }, state, {
  ...ctx, externalRun: { id: 'check', lifetimeSignal: stopCheck.signal },
});
stopCheck.abort();
assert.equal(preflightCancelled, true);
assert.deepEqual(await pendingCheck, {
  status: 'cancelled', aborted: true, outcome: 'aborted_before_side_effect', note: '交接已取消，未开始生成交接包',
});
api.check = originalCheck;
const ambiguous = await executeGenerateCommand('submit_export', { ...args, timelineId: 'timeline-' }, ctx);
assert.match(JSON.stringify(ambiguous), /不唯一/);
const soundCheck = await agentResolveExport({ ...args, resolveAction: 'check' }, state, ctx);
assert.ok('ok' in soundCheck && soundCheck.ok);
assert.deepEqual(soundCheck.warnings, [graphicAudioWarning]);
assert.equal(picks, 0);
issues = ['private-path'];
const preflight = await agentResolveExport({ ...args, resolveAction: 'check' }, state, ctx);
assert.ok('issueCodes' in preflight);
assert.deepEqual(preflight.issueCodes, ['media_unavailable']);
assert.equal(preflight.retryable, false);
assert.doesNotMatch(JSON.stringify(preflight), /private/);
issues = [];
const declined = await agentResolveExport({ ...args, openInResolve: true }, state, ctx);
assert.ok('status' in declined);
assert.equal(declined.status, 'cancelled');
assert.equal(calls, 0);
const done = await agentResolveExport({ ...args, grantId: 'model-generated' }, state, ctx);
assert.ok('status' in done);
assert.equal(done.status, 'complete');
assert.ok('warnings' in done);
assert.deepEqual(done.warnings, [graphicAudioWarning]);
assert.doesNotMatch(JSON.stringify(done), /private|local-grant/);
const directArgs = { ...args, motionGraphicsMode: 'direct' };
const directDone = await agentResolveExport(directArgs, state, ctx);
assert.ok('rendered' in directDone && directDone.rendered === 3 && directDone.native === 0);
assert.equal(directDone.progress?.phase, 'prepare');
assert.doesNotMatch(JSON.stringify(directDone), /private|local-grant/);
confirmed = true;
const partial = await agentResolveExport({ ...args, openInResolve: true }, state, ctx);
assert.ok('status' in partial);
assert.equal(partial.status, 'partial');
assert.ok('assemblyIssue' in partial);
assert.equal(partial.assemblyIssue, 'busy');
unsafePath = true;
const move = await agentResolveExport({ ...args, openInResolve: true }, state, ctx);
assert.ok('assemblyIssue' in move && 'guidance' in move);
assert.equal(move.assemblyIssue, 'unsupported_ograf_path');
assert.equal(move.retryable, false);
assert.match(String(move.guidance), /ASCII/);
assert.doesNotMatch(JSON.stringify(move), /private|local-grant/);
unsafePath = false;
retimed = true;
const review = await agentResolveExport({ ...args, openInResolve: true }, state, ctx);
assert.ok('assemblyIssue' in review && 'status' in review);
assert.equal(review.status, 'partial');
assert.equal(review.assemblyIssue, 'retime_review');
assert.equal(review.assembled, false);
assert.equal(review.retryable, false);
assert.doesNotMatch(JSON.stringify(review), /private/);
retimed = false;
fail = true;
const failed = await agentResolveExport(args, state, ctx);
assert.ok('status' in failed);
assert.equal(failed.status, 'failed');
assert.ok('reasonCode' in failed);
assert.equal(failed.reasonCode, 'compile_failed');
assert.doesNotMatch(JSON.stringify(failed), /private/);
fail = false;
wait = true;
const start = await agentResolveExport({ ...args, resolveAction: 'start' }, state, ctx);
assert.ok('jobId' in start);
const lookup = { resolveJobId: start.jobId };
assert.ok(queryResolveJob(lookup, { ...ctx, getProjectId: () => 'other' }).error);
const progress = queryResolveJob(lookup, ctx);
assert.ok('progress' in progress);
assert.equal(progress.progress?.done, 1);
queryResolveJob({ ...lookup, resolveAction: 'cancel' }, ctx);
await new Promise(resolve => setTimeout(resolve, 0));
const cancelled = queryResolveJob(lookup, ctx);
assert.ok('status' in cancelled);
assert.equal(cancelled.status, 'cancelled');
const internalController = new AbortController();
const internalCtx = { ...ctx, brollOwner: { id: 'internal', external: false, live: ctx.getDoc, signal: internalController.signal } };
const internal = await agentResolveExport({ ...args, resolveAction: 'start' }, state, internalCtx);
assert.ok('jobId' in internal);
const internalLookup = { resolveJobId: internal.jobId };
assert.ok(queryResolveJob(internalLookup, { ...internalCtx, brollOwner: { ...internalCtx.brollOwner, id: 'another' } }).error);
assert.ok(queryResolveJob(internalLookup, { ...internalCtx, externalRun: { id: 'internal' } }).error);
internalController.abort();
await new Promise(resolve => setTimeout(resolve, 0));
const internalCancelled = queryResolveJob(internalLookup, internalCtx);
assert.ok('status' in internalCancelled);
assert.equal(internalCancelled.status, 'cancelled');
const event = resolveProgress({ phase: 'preparing', percent: 0, startedAt: 0 },
  { phase: 'fallback', done: 0, total: 1, frames: { done: 150, total: 300 } });
assert.equal(event.processedFrames, 150);
assert.equal(event.percent, 40);
const directProgress = resolveProgress({ phase: 'preparing', percent: 0, startedAt: 0 },
  { phase: 'prepare', done: 50, total: 100 });
assert.equal(directProgress.percent, 42);
assert.equal(directProgress.processedFrames, 50);
assert.equal(directProgress.totalFrames, 100);
const mixedFallback = resolveProgress({ phase: 'preparing', percent: 0, startedAt: 0 },
  { phase: 'fallback', done: 0, total: 1, frames: { done: 300, total: 300 }, mixed: true });
const mixedDirect = resolveProgress(mixedFallback, { phase: 'prepare', done: 300, total: 1200, mixed: true });
assert.ok(mixedFallback.percent > 20 && mixedDirect.percent > mixedFallback.percent && mixedDirect.percent < 65);
assert.equal(validateExternalInvocation('submit_export', {
  ...directArgs, resolveAction: 'check',
}).motionGraphicsMode, 'direct');
console.log('Resolve Agent: scoped jobs, consent, cancellation, safe result and partial assembly passed');

// Real-project MCP calls use the approval ledger, not the draft's brollOwner.
// Keep persistence in memory, exposing a fake desktop only to the tool handler.
const desktopWindow = window;
Reflect.deleteProperty(globalThis, 'window');
const execute: ExternalToolExecutor = async (name, input, scope) => {
  if (name === 'submit_render_job') return execExportTool(name, input, scope);
  Object.assign(globalThis, { window: desktopWindow });
  try {
    return await executeGenerateCommand(name, input, scope);
  } finally { Reflect.deleteProperty(globalThis, 'window'); }
};
const begin = (id: string) => ExternalSessionRunLedger.start('project', 'test', id, 'external-connected', execute);
async function lastOutcome(projectId: string, runId: string) {
  const run = (await loadAgentRuntimeSidecar(projectId)).runs.find(candidate => candidate.runId === runId);
  return run?.events.findLast(event => event.type === 'tool_outcome')?.outcome?.kind;
}
const localProject = 'cancelled-handoff';
const cancelledRun = await startAgentRun({ projectId: localProject, userInput: 'export', askOnly: false });
const submitSchema = TOOL_SCHEMAS.find(schema => schema.name === 'submit_export')!;
const beforeDismiss = calls;
dismissPicker = true;
try {
  const local = await executeOpenChatCutTool(submitSchema, { ...directArgs, timelineId: state.id }, {
    ctx: { ...ctx, getState: () => state, getProjectId: () => localProject }, settings: DEFAULT_AGENT_SETTINGS,
    runRecorder: cancelledRun, onEvent: () => undefined,
    executeTool: async (name, input, scope) => execute(name, input, scope),
  });
  assert.equal((local.result as { status?: string }).status, 'cancelled');
  assert.equal(await lastOutcome(localProject, cancelledRun.runId), 'aborted_before_side_effect');
  assert.equal(local.success, false);
  const turn = new AbortController();
  api.check = async (request, id) => {
    turn.abort();
    return originalCheck(request, id);
  };
  const preflight = await executeOpenChatCutTool(submitSchema, { ...directArgs, timelineId: state.id }, {
    ctx: {
      ...ctx, getState: () => state, getProjectId: () => localProject,
      brollOwner: { id: cancelledRun.runId, external: false, live: ctx.getDoc, signal: turn.signal },
    },
    settings: DEFAULT_AGENT_SETTINGS, runRecorder: cancelledRun, onEvent: () => undefined, signal: turn.signal,
    executeTool: async (name, input, scope) => execute(name, input, scope),
  });
  assert.equal(preflight.success, false);
  assert.equal((preflight.result as { status?: string }).status, 'cancelled');
  assert.equal(await lastOutcome(localProject, cancelledRun.runId), 'aborted_before_side_effect');
  assert.equal(calls, beforeDismiss);
} finally {
  api.check = originalCheck;
  dismissPicker = false;
  await cancelledRun.finalize('aborted');
}
const owner = await begin('owner');
const other = await begin('other');
const invoke = async (ledger: ExternalSessionRunLedger, action: string, jobId?: string, signal?: AbortSignal) => {
  const input = validateExternalInvocation('submit_export', {
    ...args, resolveAction: action, timelineId: 'timeline-b', ...(jobId ? { resolveJobId: jobId } : {}),
  });
  return await ledger.executeApprovedTool(await ledger.requested('submit_export', input), input, ctx, signal) as Record<string, unknown>;
};
let disconnectedOwner = false;
try {
  const session = { id: 'owner', status: 'drafting', approvalMode: 'manual' } as ExternalEditSession;
  let current = 'timeline-a';
  let timelines = [state, { ...state, id: 'timeline-b' }];
  const live = { ...ctx, getState: () => state, getDoc: () => ({
    ...ctx.getDoc(), assets: [], mediaFolders: [], activeTimelineId: current, timelines,
  }) };
  const approvals = new ExternalBridgeApprovals(new Map([[session.id, owner]]), () => live, () => {});
  const approve = async () => {
    const guard = approvals.pendingGuard()!;
    await approvals.confirmRealTool(guard.id, true);
    return guard.summary;
  };
  const submit = (params: Record<string, unknown>, name = 'submit_export') =>
    approvals.runRealTool(session, name, params) as Promise<Record<string, unknown>>;
  confirmed = false;
  const refused = validateExternalInvocation('submit_export', { ...directArgs, openInResolve: true });
  await submit(refused);
  await approve();
  assert.equal((await submit(refused)).status, 'cancelled');
  assert.equal(await lastOutcome('project', owner.runId), 'aborted_before_side_effect');
  assert.equal(calls, beforeDismiss);
  confirmed = true;
  const direct = validateExternalInvocation('submit_export', { ...directArgs, resolveAction: 'check' });
  const checkedIds: string[] = [];
  api.check = async (request, id) => {
    checkedIds.push((request.state as Timeline).id);
    return originalCheck(request, id);
  };
  await submit(direct);
  current = 'timeline-b';
  const first = await approve();
  const retry = await submit(direct);
  assert.deepEqual(checkedIds, [], '同一请求切换到 B 后不得沿用 A 的批准');
  assert.equal(retry.status, 'pending');
  assert.match(first, /时间线=timeline-a/);
  assert.match(await approve(), /时间线=timeline-b/);
  await submit(direct);
  assert.deepEqual(checkedIds, ['timeline-b']);
  const prefix = { ...direct, timelineId: 'timeline-a' };
  timelines = [{ ...state, id: 'timeline-a-1' }, timelines[1]];
  await submit(prefix);
  assert.match(await approve(), /时间线=timeline-a-1/);
  timelines = [{ ...state, id: 'timeline-a-2' }, timelines[1]];
  assert.equal((await submit(prefix)).status, 'pending');
  assert.match(await approve(), /时间线=timeline-a-2/);
  const consume = approvals.approvalGate.consume.bind(approvals.approvalGate);
  approvals.approvalGate.consume = async input => {
    const approved = await consume(input);
    timelines = [{ ...state, id: 'timeline-a-2-new' }, timelines[1]];
    return approved;
  };
  await submit(prefix);
  assert.deepEqual(checkedIds, ['timeline-b', 'timeline-a-2']);
  approvals.approvalGate.consume = consume;
  for (const format of ['video', 'audio', 'subtitles', 'xml']) {
    const input = { format };
    current = 'timeline-b';
    await submit(input);
    assert.match(await approve(), /时间线=timeline-b/);
    current = 'timeline-a-2-new';
    assert.equal((await submit(input)).status, 'pending');
    await approvals.confirmRealTool(approvals.pendingGuard()!.id, false);
  }
  for (const resolveAction of ['status', 'cancel']) {
    await submit({ ...direct, resolveAction, resolveJobId: 'job-1' });
    const guard = approvals.pendingGuard()!;
    assert.match(guard.summary, /交接任务=job-1/);
    assert.doesNotMatch(guard.summary, /时间线=/);
    await approvals.confirmRealTool(guard.id, false);
  }
  await submit({}, 'submit_render_job');
  const renderGuard = await approve();
  assert.match(renderGuard, /时间线=timeline-a-2-new/);
  current = 'timeline-b';
  assert.equal((await submit({}, 'submit_render_job')).status, 'pending');
  assert.match(await approve(), /时间线=timeline-b/);
  const previousFetch = globalThis.fetch;
  const rendered: string[] = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(url, '/export/job');
    rendered.push(JSON.parse(String(init?.body)).timelineId);
    return Response.json({ renderId: 'synthetic-render' });
  };
  try {
    approvals.approvalGate.consume = async input => {
      const approved = await consume(input);
      current = 'timeline-a-2-new';
      return approved;
    };
    assert.equal((await submit({}, 'submit_render_job')).renderId, 'synthetic-render');
    assert.deepEqual(rendered, ['timeline-b']);
  } finally {
    globalThis.fetch = previousFetch;
    approvals.approvalGate.consume = consume;
  }
  approvals.approvalGate.clear();
  api.check = originalCheck;
  issues = ['private-path'];
  const checked = await invoke(owner, 'check');
  assert.deepEqual(checked.issueCodes, ['media_unavailable']);
  assert.doesNotMatch(JSON.stringify(checked), /private/);
  issues = [];
  const requestController = new AbortController();
  const external = await invoke(owner, 'start', undefined, requestController.signal);
  requestController.abort();
  assert.equal(external.status, 'running');
  const id = String(external.jobId);
  assert.ok((await invoke(other, 'status', id)).error);
  assert.ok((await invoke(other, 'cancel', id)).error);
  assert.equal((await invoke(owner, 'status', id)).status, 'running');
  await invoke(owner, 'cancel', id);
  assert.equal((await invoke(owner, 'status', id)).status, 'cancelled');
  assert.equal(await lastOutcome('project', owner.runId), 'outcome_unknown',
    '取消已启动的任务不能宣称未产生副作用');
  const disconnected = await invoke(owner, 'start');
  const unaffected = await invoke(other, 'start');
  await owner.disconnect();
  disconnectedOwner = true;
  await new Promise(resolve => setTimeout(resolve, 0));
  const disconnectedJob = queryResolveJob({ resolveJobId: String(disconnected.jobId) }, { ...ctx, externalRun: { id: owner.runId } });
  assert.ok('status' in disconnectedJob);
  assert.equal(disconnectedJob.status, 'cancelled');
  assert.equal((await invoke(other, 'status', String(unaffected.jobId))).status, 'running');
  await other.finalize('aborted', 'discard');
  await new Promise(resolve => setTimeout(resolve, 0));
  const discarded = queryResolveJob({ resolveJobId: String(unaffected.jobId) }, { ...ctx, externalRun: { id: other.runId } });
  assert.ok('status' in discarded);
  assert.equal(discarded.status, 'cancelled');
} finally {
  for (const ledger of [owner, other]) {
    if (ledger === owner && disconnectedOwner) continue;
    await ledger.finalize('completed', 'test');
    await ledger.disconnect();
  }
}
console.log('Resolve MCP approval ledger: scoped status and cancellation across two sessions passed');

// Expiry also fences background work when no transport calls arrive to renew ownership.
const expiredLease = new AgentRunRecorder('test-expiry', 'test-run', 'test-token', Date.now() + 5);
await new Promise(resolve => setTimeout(resolve, 20));
assert.equal(expiredLease.lifetimeSignal.aborted, true);
expiredLease.stopLease();
