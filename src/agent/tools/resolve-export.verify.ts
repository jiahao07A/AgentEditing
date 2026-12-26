import assert from 'node:assert/strict';
import { ExternalSessionRunLedger, type ExternalToolExecutor } from '../external-run-ledger';
import { validateExternalInvocation } from '../external-tool-schemas';
import type { AgentContext } from '../context';
import type { Timeline } from '../../editor/types';
import type { ResolveDesktopApi } from '../../../shared/resolve-handoff';
import { agentResolveExport, queryResolveJob } from './resolve-export';
import { executeGenerateCommand } from './generate-tool-handlers';
import { resolveProgress } from '../../export/resolveHandoff';
import { AgentRunRecorder } from '../runtime-ledger';

const state: Timeline = { id: 'timeline-a', name: 'A', order: 0, width: 1920, height: 1080, fps: 30, items: [], selectedId: null };
const ctx = {
  getProjectId: () => 'project',
  getDoc: () => ({ timelines: [state, { ...state, id: 'timeline-b' }], activeTimelineId: state.id }),
} as unknown as AgentContext;
const args = { motionGraphicsMode: 'ograf', format: 'xml', nleFormat: 'fcp_xml_resolve' };
let calls = 0;
let picks = 0;
let confirmed = false;
let wait = false;
let fail = false;
let retimed = false;
let unsafePath = false;
let issues: string[] = [];
const cancellations = new Map<string, () => void>();
const api: ResolveDesktopApi = {
  async importPackage() { return null; },
  async check() { return { connection: 'ready', sources: 1, designs: 2, fallback: 0, issues, issueCodes: issues.length ? ['media_unavailable'] : [] }; },
  async run(id, request, notify) {
    calls++;
    assert.equal(request.grantId, 'local-grant');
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
    selectExportDirectory: async () => { picks++; return { grantId: 'local-grant' }; },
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
assert.deepEqual(await pendingCheck, { status: 'cancelled' });
api.check = originalCheck;
const ambiguous = await executeGenerateCommand('submit_export', { ...args, timelineId: 'timeline-' }, ctx);
assert.match(JSON.stringify(ambiguous), /不唯一/);
await agentResolveExport({ ...args, resolveAction: 'check' }, state, ctx);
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
assert.equal(validateExternalInvocation('submit_export', {
  ...directArgs, resolveAction: 'check',
}).motionGraphicsMode, 'direct');
console.log('Resolve Agent: scoped jobs, consent, cancellation, safe result and partial assembly passed');

// Real-project MCP calls use the approval ledger, not the draft's brollOwner.
// Keep persistence in memory, exposing a fake desktop only to the tool handler.
const desktopWindow = window;
Reflect.deleteProperty(globalThis, 'window');
const execute: ExternalToolExecutor = async (name, input, scope) => {
  Object.assign(globalThis, { window: desktopWindow });
  try {
    return await executeGenerateCommand(name, input, scope);
  } finally { Reflect.deleteProperty(globalThis, 'window'); }
};
const begin = (id: string) => ExternalSessionRunLedger.start('project', 'test', id, 'external-connected', execute);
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
