import {
  BROLL_RESTART_MESSAGE,
  assertDraftApprovalMode,
  checkpointExternalEditSession,
  createExternalEditSession,
  ExternalEditSessionOutcomeError,
  isExternalEditSessionStale,
  revisionOf,
  type ExternalEditSession,
} from './external-edit-session';
import type { StoredExternalProposal } from '../persist/externalProposalStore';
import type { ProjectDoc } from '../editor/types';
import type { ExternalSessionRunLedger } from './external-run-ledger';
import { previewRequest, readOnlyRequest, type BrollIntent } from './broll/intent';
import { bindBroll, isBrollRequest } from './broll/owners';

export const EXTERNAL_ACTIVE_STATUSES = new Set<ExternalEditSession['status']>([
  'drafting',
  'awaiting_review',
]);

export function throwIfExternalCallCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new ExternalEditSessionOutcomeError(
      'cancelled',
      'The external editor call was cancelled before it completed.',
    );
  }
}

export function externalSessionId(args: Record<string, unknown>): string {
  const value = args.editSessionId;
  if (typeof value !== 'string' || !value.trim()) {
    throw new ExternalEditSessionOutcomeError('rejected', 'editSessionId is required');
  }
  return value.trim();
}

export function findActiveExternalSession(
  sessions: ReadonlyMap<string, ExternalEditSession>,
): ExternalEditSession | undefined {
  return [...sessions.values()].find((session) => EXTERNAL_ACTIVE_STATUSES.has(session.status));
}

/** Do not expose the session until both the run and its first checkpoint are
 * durable. If the caller leaves during either write, retire only this run. */
export async function startExternalSession(input: {
  doc: ProjectDoc;
  args: Record<string, unknown>;
  active?: ExternalEditSession;
  intent?: BrollIntent;
  confirmActive: (session: ExternalEditSession) => Promise<void>;
  start: (session: ExternalEditSession) => Promise<ExternalSessionRunLedger>;
  save: (record: StoredExternalProposal) => Promise<void>;
  checkCurrent: () => void;
  install: (session: ExternalEditSession, run: ExternalSessionRunLedger) => void;
}): Promise<ExternalEditSession> {
  const { active, intent, args } = input;
  if (active) {
    if (args.reuseExisting !== true || intent || active.brollIntent) {
      throw new ExternalEditSessionOutcomeError(
        'rejected',
        'An edit session is already active. Call list_edit_sessions to inspect it before recovery or discard.',
      );
    }
    assertDraftApprovalMode(active, args.approvalMode);
    await input.confirmActive(active);
    input.checkCurrent();
    return active;
  }
  const manual = intent && (intent.readOnly || readOnlyRequest(intent.request) || previewRequest(intent.request));
  const session = createExternalEditSession(input.doc, args.clientName, manual ? 'manual' : args.approvalMode);
  const run = await input.start(session);
  let saved = false;
  try {
    input.checkCurrent();
    if (intent) {
      session.brollIntent = intent;
      if (isBrollRequest(intent.request)) bindBroll(session.id);
    }
    await input.save(storedExternalSession(session, 'drafting', undefined, run.runId));
    saved = true;
    input.checkCurrent();
    input.install(session, run);
    return session;
  } catch (error) {
    try {
      if (saved) await input.save(storedExternalSession(session, 'cancelled', undefined, run.runId));
      await run.finalize('aborted', 'External session did not finish opening.');
    } finally {
      await run.disconnect();
    }
    throw error;
  }
}

export function storedExternalSession(
  session: ExternalEditSession,
  status: StoredExternalProposal['status'] = session.status === 'drafting'
    ? 'drafting'
    : 'awaiting_review',
  appliedOperationCount?: number,
  agentRunId?: string,
): StoredExternalProposal {
  const drafting = status === 'drafting' && session.status === 'drafting';
  return {
    sessionId: session.id,
    clientName: session.clientName,
    approvalMode: session.approvalMode,
    status,
    baseRevision: session.baseRevision,
    createdAt: session.createdAt,
    operationCount: session.operationCount,
    appliedOperationCount,
    agentRunId: agentRunId ?? session.proposal?.agentRunId,
    draftCheckpoint: drafting ? checkpointExternalEditSession(session) : undefined,
    proposal: drafting ? null : session.proposal,
  };
}

export interface ExternalBindingIdentity {
  readonly projectId: string;
  readonly editorInstanceId: string;
  readonly baseRevision: string;
}

export async function validateExternalBridgeBinding(input: {
  readonly binding: ExternalBindingIdentity;
  readonly projectId: string;
  readonly editorInstanceId: string;
  readonly sessions: ReadonlyMap<string, ExternalEditSession>;
  readonly currentDoc: ProjectDoc;
  readonly markStale: (session: ExternalEditSession) => Promise<void>;
}): Promise<void> {
  if (input.binding.projectId !== input.projectId
      || input.binding.editorInstanceId !== input.editorInstanceId) {
    throw new ExternalEditSessionOutcomeError(
      'stale',
      'The editor call belongs to a different project or editor instance.',
    );
  }
  if (input.binding.baseRevision === revisionOf(input.currentDoc)) return;
  // Only this call is out of date. The active draft is kept: draft tools rebase
  // it onto the live project themselves, so one lagging call must not destroy
  // an agent's work.
  throw new ExternalEditSessionOutcomeError(
    'stale',
    `Project ${input.projectId} changed after this call was issued; retry the call.`,
  );
}

export function externalSessionInfo(input: {
  readonly session: ExternalEditSession;
  readonly currentDoc: ProjectDoc;
  readonly warning?: string;
  readonly unconfirmed?: string;
  readonly runId?: string;
}): Record<string, unknown> {
  const { session } = input;
  return {
    editSessionId: session.id,
    status: session.status,
    clientName: session.clientName,
    approvalMode: session.approvalMode,
    baseRevision: session.baseRevision,
    operationCount: session.operationCount,
    agentRunId: input.runId ?? session.proposal?.agentRunId,
    appliedOperationCount: session.appliedOperationCount,
    warning: input.unconfirmed ?? (session.brollRestartRequired && EXTERNAL_ACTIVE_STATUSES.has(session.status)
      ? BROLL_RESTART_MESSAGE : input.warning),
    stale: EXTERNAL_ACTIVE_STATUSES.has(session.status)
      ? isExternalEditSessionStale(session, input.currentDoc)
      : undefined,
    editorUrl: typeof window === 'undefined' ? undefined : window.location.href,
    approvalLocation: !input.unconfirmed && !session.brollRestartRequired && session.status === 'awaiting_review' && session.approvalMode === 'manual'
      ? 'AgentEditing project UI'
      : undefined,
    updatedAt: new Date(session.updatedAt).toISOString(),
  };
}
