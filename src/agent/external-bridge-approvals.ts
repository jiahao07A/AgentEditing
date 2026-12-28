import type { AgentContext } from './context';
import { ExternalEditSessionOutcomeError, type ExternalEditSession } from './external-edit-session';
import { ExternalApprovalGate } from './external-approval-gate';
import { invocationFromApproval, type ExternalSessionRunLedger } from './external-run-ledger';
import type { ExternalGuardRequest } from './external-bridge-types';
import { formatToolApprovalDetails } from './approval-details';
import { redactTextForAgentRuntime } from './runtime-artifact';
import { exportTimeline } from './tools/timeline-target';

function bindExportTarget(tool: string, args: Record<string, unknown>, context: AgentContext) {
  if (tool !== 'submit_export' && tool !== 'submit_render_job') return { args, context };
  if (tool === 'submit_export' && (args.resolveAction === 'status' || args.resolveAction === 'cancel')) {
    return { args, context };
  }
  // Capture before the asynchronous approval digest and ledger writes. The render
  // queue reads activeTimelineId, while synchronous exports also accept prefixes.
  const doc = context.getDoc();
  const target = exportTimeline(doc, tool === 'submit_export' ? args.timelineId : undefined);
  return {
    args: { ...args, timelineId: target.id },
    context: { ...context, getDoc: () => doc },
  };
}

export class ExternalBridgeApprovals {
  readonly approvalGate = new ExternalApprovalGate();
  private readonly runs: ReadonlyMap<string, ExternalSessionRunLedger>;
  private readonly getContext: () => AgentContext;
  private readonly notify: (guard: ExternalGuardRequest) => void;

  constructor(runs: ReadonlyMap<string, ExternalSessionRunLedger>, getContext: () => AgentContext,
    notify: (guard: ExternalGuardRequest) => void) {
    this.runs = runs;
    this.getContext = getContext;
    this.notify = notify;
  }

  async runRealTool(
    session: ExternalEditSession,
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (session.status !== 'drafting') {
      throw new ExternalEditSessionOutcomeError(
        'rejected',
        `Edit session ${session.id} is ${session.status}; real-project tools require drafting status.`,
      );
    }
    const run = this.runs.get(session.id);
    if (!run) throw new Error(`Agent run for edit session ${session.id} is unavailable.`);
    const bound = bindExportTarget(name, args, this.getContext());
    const operationId = typeof args.operationId === 'string' ? args.operationId : undefined;
    const approved = await this.approvalGate.consume({
      sessionId: session.id, runId: run.runId, tool: name, args: bound.args, operationId,
    });
    if (!approved) {
      // auto (YOLO) sessions skip the confirmation card entirely — the
      // client explicitly opted into unapproved real-project execution.
      if (session.approvalMode === 'auto') {
        const invocation = await run.requested(name, bound.args);
        return run.executeApprovedTool(invocation, bound.args, bound.context, signal);
      }
      return this.requestRealToolApproval(session, run, name, bound.args);
    }
    return run.executeApprovedTool(
      invocationFromApproval(approved),
      bound.args,
      bound.context,
      signal,
    );
  }

  async requestRealToolApproval(
    session: ExternalEditSession,
    run: ExternalSessionRunLedger,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const invocation = await run.requested(tool, args);
    const presentation = tool === 'search_media' ? {
      summary: '确认本轮配片范围 · ' + (session.approvalMode === 'auto' ? '自动应用' : '先看草案'),
      details: [{ kind: 'target' as const, label: '仅在以下范围内使用素材与剪辑', value: String((args.broll as Record<string,unknown>)?.request ?? args.sharedFolder) }],
    } : formatToolApprovalDetails(tool, args);
    const guard = await this.approvalGate.request({
      sessionId: session.id,
      runId: run.runId,
      toolCallId: invocation.toolCallId,
      tool,
      argsDigest: invocation.argsDigest,
      operationId: invocation.operationId,
      summary: presentation.summary,
      details: presentation.details,
    }, (entry) => run.approvalRequested(entry));
    this.notify({
      kind: 'real_tool_confirmation', id: guard.guardId, sessionId: session.id, tool,
      summary: guard.summary, details: guard.details,
      argsDigest: guard.argsDigest,
      operationId: guard.operationId ? redactTextForAgentRuntime(guard.operationId) : undefined,
    });
    return {
      needs_confirmation: true,
      confirmationId: guard.guardId,
      tool,
      status: 'pending',
      note: '这个操作会作用于真实工程。请在 AgentEditing 中确认后重试同一次调用。',
    };
  }
  async confirmRealTool(guardId: string, allow: boolean): Promise<void> {
    await this.approvalGate.resolve(guardId, allow, async (binding, decision) => {
      const run = this.runs.get(binding.sessionId);
      if (!run || run.runId !== binding.runId) {
        throw new Error(`Agent run ${binding.runId} is not active.`);
      }
      await run.approvalDecision(binding, decision);
    });
  }
  pendingGuard(): ExternalGuardRequest | null {
    const pending = this.approvalGate.pending();
    return pending ? {
      kind: 'real_tool_confirmation', id: pending.guardId, sessionId: pending.sessionId, tool: pending.tool,
      summary: pending.summary, details: pending.details,
      argsDigest: pending.argsDigest,
      operationId: pending.operationId ? redactTextForAgentRuntime(pending.operationId) : undefined,
    } : null;
  }
}
