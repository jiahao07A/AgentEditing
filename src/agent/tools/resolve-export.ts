import { handoffRequest, runResolveHandoff } from '../../export/resolveHandoff';
import type { TimelineState } from '../../editor/types';
import type { AgentContext } from '../context';
import type { GenerateArgs } from './generate-tool-input';
import { graphicAudioWarning, ografPathIssue, ografPathWarning, type HandoffProgress } from '../../../shared/resolve-handoff';

interface AgentHandoff {
  owner: string;
  controller: AbortController;
  status: 'running' | 'complete' | 'partial' | 'cancelled' | 'failed';
  progress?: HandoffProgress;
  result?: {
    packageReady?: boolean;
    assembled?: boolean;
    native?: number;
    rendered?: number;
    designs?: number;
    warningCount?: number;
    warnings?: string[];
    assemblyIssue?: string;
    guidance?: string;
    reasonCode?: string;
    retryable?: boolean;
    error?: string;
  };
}

const jobs = new Map<string, AgentHandoff>();
function jobOwner(ctx: AgentContext) {
  const project = ctx.getProjectId?.();
  const scope = ctx.externalRun ? ['external-run', ctx.externalRun.id] : ctx.brollOwner
    ? [ctx.brollOwner.external ? 'external-draft' : 'internal', ctx.brollOwner.id] : null;
  return project ? JSON.stringify([project, scope]) : undefined;
}

export function queryResolveJob(args: GenerateArgs, ctx: AgentContext) {
  const id = String(args.resolveJobId ?? '');
  const job = jobs.get(id);
  if (!job || job.owner !== jobOwner(ctx) || ctx.brollOwner?.readOnly) return { error: '找不到当前工程的交接任务' };
  if (args.resolveAction === 'cancel' && job.status === 'running') job.controller.abort();
  return { jobId: id, status: job.status, progress: job.progress, ...job.result };
}

const preflightCodes = new Set(['media_unavailable', 'template_blocked', 'fallback_required']);
const assemblyCodes = new Set([ografPathIssue, 'retime_review', 'cancelled', 'missing', 'busy', 'rendering', 'unsupported', 'unavailable', 'verification_failed']);
const phases = new Set(['preflight', 'compile', 'carrier', 'fallback', 'prepare', 'package', 'connect', 'import', 'mount', 'verify']);

function cancelledBeforeHandoff() {
  return {
    status: 'cancelled', aborted: true, outcome: 'aborted_before_side_effect',
    note: '交接已取消，未开始生成交接包',
  } as const;
}

export async function agentResolveExport(args: GenerateArgs, state: TimelineState, ctx: AgentContext) {
  const owner = jobOwner(ctx);
  const lifetime = ctx.externalRun ? ctx.externalRun.lifetimeSignal : ctx.brollOwner?.signal;
  const requestSignal = ctx.externalRun?.signal;
  const signals = [lifetime, requestSignal].filter((value): value is AbortSignal => !!value);
  const signal = AbortSignal.any(signals);
  if (!owner || ctx.brollOwner?.readOnly) return { error: '请在已确认的可写工程中导出' };
  if (signal.aborted) return cancelledBeforeHandoff();
  const desktop = typeof window !== 'undefined' && window.openChatCutDesktop;
  if (!desktop || desktop.platform !== 'win32' || !desktop.resolveHandoff) return { error: '需要 Windows 桌面版' };
  if (args.motionGraphicRenderKeys !== undefined || ['startFrame', 'endFrameExclusive', 'startSeconds', 'endSeconds']
    .some(field => args[field] !== undefined)) return { error: '达芬奇交接仅支持整条时间线，不接受预渲染标识或局部区间' };
  const openInResolve = args.openInResolve === true;
  const request = handoffRequest(state, String(args.name || 'Timeline'), '', args.includeHiddenTracks === true, {
    fallback: args.fallbackMode === 'prores', direct: args.motionGraphicsMode === 'direct', openInResolve,
  });
  request.projectId = ctx.getProjectId?.();
  const checkId = crypto.randomUUID();
  const stopCheck = () => { void desktop.resolveHandoff!.cancel(checkId).catch(() => undefined); };
  signal.addEventListener('abort', stopCheck, { once: true });
  const check = await desktop.resolveHandoff.check(request, checkId)
    .catch(() => null).finally(() => signal.removeEventListener('abort', stopCheck));
  if (signal.aborted) return cancelledBeforeHandoff();
  if (!check) return { error: '交接检查失败，请在本机导出面板查看详情', reasonCode: 'preflight_failed', retryable: true };
  const guidance = check.warnings?.includes(graphicAudioWarning) ? { warnings: [graphicAudioWarning] } : {};
  const summary = { sources: check.sources, designs: check.designs, fallback: check.fallback, connection: check.connection, ...guidance };
  if (owner !== jobOwner(ctx) || signal?.aborted) return { error: '工程或会话已变化' };
  if (check.issues.length) return {
    error: '素材或动画未通过校验，请查看本机导出面板', issues: check.issues.length,
    issueCodes: [...new Set((check.issueCodes?.length ? check.issueCodes : ['preflight_failed']).map(code => preflightCodes.has(code) ? code : 'preflight_failed'))],
    retryable: false, ...summary,
  };
  if (args.resolveAction === 'check') return { ok: true, ...summary };
  if (openInResolve && !window.confirm('允许本次导出后启动达芬奇并新建工程？已有工程不会被自动关闭。')) {
    return cancelledBeforeHandoff();
  }
  // Agent calls must use a user-chosen directory, never an argument supplied by a model.
  const destination = await desktop.selectExportDirectory();
  if (!destination || owner !== jobOwner(ctx) || signal.aborted) return cancelledBeforeHandoff();
  request.grantId = destination.grantId;
  const id = crypto.randomUUID();
  const job: AgentHandoff = { owner, status: 'running', controller: new AbortController() };
  for (const [key, old] of jobs) if (jobs.size >= 32 && old.status !== 'running') jobs.delete(key);
  if (jobs.size >= 32) return { error: '当前任务过多，请稍后重试' };
  jobs.set(id, job);
  // The asynchronous job belongs to the run, not the request which returned its ID.
  const jobSignal = args.resolveAction === 'start' ? lifetime : signal;
  const cancel = () => job.controller.abort();
  jobSignal?.addEventListener('abort', cancel, { once: true });
  if (jobSignal?.aborted) cancel();
  const operation = runResolveHandoff(request, job.controller.signal, event => { job.progress = event; });
  const done = operation.then(result => {
    job.status = openInResolve && (!result.project || result.assemblyIssue) ? 'partial' : 'complete';
    job.result = {
      packageReady: true, assembled: !!result.project && !result.assemblyIssue, native: result.native, rendered: result.rendered,
      designs: result.designs, warningCount: result.warnings.length, ...guidance,
      ...(job.status === 'partial' ? {
        assemblyIssue: assemblyCodes.has(result.assemblyIssue ?? '') ? result.assemblyIssue : 'verification_failed',
        retryable: result.assemblyIssue !== 'retime_review' && result.assemblyIssue !== ografPathIssue,
        ...(result.assemblyIssue === ografPathIssue ? { guidance: ografPathWarning } : {}),
      } : {}),
    };
  }, () => {
    job.status = job.controller.signal.aborted ? 'cancelled' : 'failed';
    const phase = job.progress?.phase;
    job.result = {
      error: job.status === 'cancelled' ? '交接已取消' : '交接失败，请核对本机目录和导出报告',
      reasonCode: job.status === 'cancelled' ? 'cancelled' : `${phase && phases.has(phase) ? phase : 'preflight'}_failed`,
      retryable: true,
    };
  }).finally(() => jobSignal?.removeEventListener('abort', cancel));
  if (args.resolveAction === 'start') return { jobId: id, status: job.status, ...summary };
  await done;
  return queryResolveJob({ resolveJobId: id }, ctx);
}
