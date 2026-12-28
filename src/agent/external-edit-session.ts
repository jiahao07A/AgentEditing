import type { AgentContext } from './context';
import { inBrollSession } from './broll/owners';
import { shotOperations, buildProposal, hasEditTarget, sameReplayTargets, type Operation, type Proposal } from './proposal';
import { makeDraft, projectReduce, type DraftEngine } from '../editor/store';
import type { ProjectDoc } from '../editor/types';
import { canReplayTabEdit, originalTimelineFields, type TimelineFields } from './proposal-write-target';

export type ExternalEditSessionTerminalStatus =
  | 'applied'
  | 'rejected'
  | 'cancelled'
  | 'stale'
  | 'failed';

export type ExternalEditSessionStatus =
  | 'drafting'
  | 'awaiting_review'
  | ExternalEditSessionTerminalStatus;

export type ExternalApprovalMode = 'manual' | 'auto';

export interface ExternalEditSession {
  brollIntent?: import('./broll/intent').BrollIntent;
  /** On reload the shot evidence and user-approved scope cannot be reconstructed. */
  brollRestartRequired?: true;
  /** Set only when a checkpoint is reopened on a different revision. */
  restoredTimelineId?: string | null;
  restoredTimelineFields?: TimelineFields[];
  id: string;
  clientName: string;
  approvalMode: ExternalApprovalMode;
  status: ExternalEditSessionStatus;
  baseRevision: string;
  baseDoc: ProjectDoc;
  draft: DraftEngine | null;
  operations: Operation[];
  operationCount: number;
  proposal: Proposal | null;
  createdAt: number;
  updatedAt: number;
  appliedOperationCount?: number;
}
export interface ExternalDraftCheckpoint {
  version: 1;
  brollRestricted?: true;
  /** Older checkpoints stored only the final active tab, which may differ. */
  baseTimelineId?: string;
  baseTimelineFields?: TimelineFields[];
  sessionId: string;
  clientName: string;
  approvalMode: ExternalApprovalMode;
  baseRevision: string;
  draftDoc: ProjectDoc;
  operations: Operation[];
  createdAt: number;
  updatedAt: number;
}


export class ExternalEditSessionOutcomeError extends Error {
  readonly outcome: Exclude<ExternalEditSessionTerminalStatus, 'applied'>;
  readonly code?: 'APPROVAL_MODE_MISMATCH';

  constructor(
    outcome: Exclude<ExternalEditSessionTerminalStatus, 'applied'>,
    message: string,
    code?: 'APPROVAL_MODE_MISMATCH',
  ) {
    super(message);
    this.name = 'ExternalEditSessionOutcomeError';
    this.outcome = outcome;
    this.code = code;
  }
}

function canonicalProjectJson(doc: ProjectDoc): string {
  return JSON.stringify(doc, (_key, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
  });
}

export function revisionOf(doc: ProjectDoc): string {
  const input = canonicalProjectJson(doc);
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `v${doc.version}-${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

function normalizedClientName(value: unknown): string {
  if (typeof value !== 'string') return 'External Agent';
  const name = value.trim().slice(0, 40);
  return name || 'External Agent';
}

function normalizedApprovalMode(value: unknown): ExternalApprovalMode {
  if (value === undefined || value === 'manual') return 'manual';
  if (value === 'auto') return 'auto';
  throw new Error('approvalMode must be "manual" or "auto".');
}

export function assertDraftApprovalMode(session: ExternalEditSession, requested: unknown): void {
  assertDraftResumable(session);
  if (session.approvalMode !== normalizedApprovalMode(requested)) {
    throw new ExternalEditSessionOutcomeError('rejected',
      'The requested approval mode differs from the existing draft. Inspect list_edit_sessions and preserve the original draft.',
      'APPROVAL_MODE_MISMATCH');
  }
}

export const BROLL_RESTART_MESSAGE = '原配片范围和镜头核对记录已失效，请丢弃旧草案并重新发起配片。';
export function assertDraftResumable(session: ExternalEditSession): void {
  if (session.brollRestartRequired) throw new ExternalEditSessionOutcomeError('stale', BROLL_RESTART_MESSAGE);
}

export function isExternalEditSessionStale(session: ExternalEditSession, liveDoc: ProjectDoc): boolean {
  return !!session.brollRestartRequired || session.baseRevision !== revisionOf(liveDoc);
}

/**
 * Move a drafting session onto the current live project instead of declaring it
 * stale. The revision is a hash of the whole project, so unrelated live changes
 * (a transcript landing, an autosave) used to destroy an agent's draft.
 * Timeline actions implicitly target the active tab. Never let replay route
 * them to another tab, or continue after a missing prerequisite.
 */
export function rebaseExternalEditSession(
  session: ExternalEditSession,
  liveDoc: ProjectDoc,
): ExternalEditSession | null {
  if (session.status !== 'drafting' || !session.draft || session.brollRestartRequired) return null;
  const actions = session.operations.flatMap(operation => operation.actions);
  let original = session.restoredTimelineId === undefined ? session.baseDoc : null;
  if (actions.length && (original?.activeTimelineId ?? session.restoredTimelineId) !== liveDoc.activeTimelineId) return null;
  let draftDoc = liveDoc;
  try {
    for (const action of actions) {
      for (const edit of action.type === 'batch' ? action.actions : [action]) {
        if (edit.type === 'tl.broll' || edit.type === 'tl.setDoc' || edit.type === 'setFullState') return null;
        if (!hasEditTarget(draftDoc, edit)) return null;
        if (!original && !canReplayTabEdit(edit, session.restoredTimelineFields, liveDoc,
          draftDoc.activeTimelineId)) return null;
        const next = projectReduce(draftDoc, edit);
        if (next === draftDoc && (edit.type !== 'tl.switch' || (action.type === 'batch' && action.requireAll))) return null;
        if (original) {
          const expected = projectReduce(original, edit);
          if (expected.activeTimelineId !== next.activeTimelineId
              || !sameReplayTargets(edit, original, expected, draftDoc, next, true)) return null;
          original = expected;
        }
        draftDoc = next;
      }
    }
    if (actions.length && draftDoc.activeTimelineId !== session.draft.getDoc().activeTimelineId) return null;
  } catch {
    return null;
  }
  return {
    ...session,
    restoredTimelineId: undefined,
    restoredTimelineFields: undefined,
    baseDoc: liveDoc,
    baseRevision: revisionOf(liveDoc),
    draft: makeDraft(draftDoc),
    updatedAt: Date.now(),
  };
}

export function createExternalEditSession(
  baseDoc: ProjectDoc,
  clientName?: unknown,
  approvalMode?: unknown,
): ExternalEditSession {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    clientName: normalizedClientName(clientName),
    approvalMode: normalizedApprovalMode(approvalMode),
    status: 'drafting',
    baseRevision: revisionOf(baseDoc),
    baseDoc,
    draft: makeDraft(baseDoc),
    operations: [],
    operationCount: 0,
    proposal: null,
    createdAt: now,
    updatedAt: now,
  };
}
export function checkpointExternalEditSession(
  session: ExternalEditSession,
): ExternalDraftCheckpoint {
  if (session.status !== 'drafting' || !session.draft) {
    throw new Error(`Edit session ${session.id} is ${session.status}, not drafting.`);
  }
  return {
    version: 1,
    ...((session.brollRestartRequired || inBrollSession(session.id)) && { brollRestricted: true as const }),
    sessionId: session.id,
    clientName: session.clientName,
    approvalMode: session.approvalMode,
    baseRevision: session.baseRevision,
    baseTimelineId: session.baseDoc.activeTimelineId,
    baseTimelineFields: originalTimelineFields(session.baseDoc),
    draftDoc: session.draft.getDoc(),
    operations: session.operations,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}

export function restoreDraftingExternalEditSession(
  checkpoint: ExternalDraftCheckpoint,
  baseDoc: ProjectDoc,
): ExternalEditSession {
  const restricted = checkpoint.brollRestricted
    || checkpoint.operations.some(op => op.actions.some(action => action.type === 'tl.broll'));
  return {
    id: checkpoint.sessionId,
    ...(checkpoint.baseRevision !== revisionOf(baseDoc) && {
      restoredTimelineId: checkpoint.baseTimelineId ?? null,
      restoredTimelineFields: checkpoint.baseTimelineFields,
    }),
    ...(restricted && { brollRestartRequired: true as const }),
    clientName: normalizedClientName(checkpoint.clientName),
    approvalMode: normalizedApprovalMode(checkpoint.approvalMode),
    status: 'drafting',
    baseRevision: checkpoint.baseRevision,
    baseDoc,
    draft: makeDraft(checkpoint.draftDoc),
    operations: checkpoint.operations,
    operationCount: checkpoint.operations.length,
    proposal: null,
    createdAt: checkpoint.createdAt,
    updatedAt: checkpoint.updatedAt,
  };
}

/** Draft contexts deliberately omit live project navigation/rename callbacks.
 *  The session's approvalMode still reaches the external real-tool gate, so
 *  auto (YOLO) sessions skip that external-client confirmation. */
export function externalDraftContext(session: ExternalEditSession, live: AgentContext, signal?:AbortSignal): AgentContext {
  if (!session.draft) throw new Error(`Edit session ${session.id} is no longer writable.`);
  return {
    commands: session.draft.commands,
    brollOwner: { ...session.brollIntent, id: session.id, external: true, live: live.getDoc, signal },
    getState: session.draft.getState,
    getDoc: session.draft.getDoc,
    getCreativeMode: live.getCreativeMode,
    setCreativeMode: live.setCreativeMode,
    templates: live.templates,
    audio: live.audio,
    getProjectId: live.getProjectId,
    getOfflineMediaSrcs: live.getOfflineMediaSrcs,
    getApprovalMode: () => session.approvalMode,
  };
}

/** Isolate one tool call so a throwing tool cannot leave a half-written draft. */
export function forkExternalEditSession(session: ExternalEditSession): ExternalEditSession {
  assertDraftResumable(session);
  if (session.status !== 'drafting' || !session.draft) {
    throw new Error(`Edit session ${session.id} is ${session.status}, not drafting.`);
  }
  return { ...session, draft: makeDraft(session.draft.getDoc()) };
}

/** Capture only EditorCore actions; the live project remains untouched. */
export function captureExternalToolActions(
  session: ExternalEditSession,
  tool: string,
  args: Record<string, unknown>,
): ExternalEditSession {
  if (!session.draft) throw new Error(`Edit session ${session.id} is no longer writable.`);
  const actions = session.draft.takeActions();
  const operations = actions.length
    ? [...session.operations, ...shotOperations(tool, args, actions)]
    : session.operations;
  return { ...session, operations, operationCount: operations.length, updatedAt: Date.now() };
}

export function reviewExternalEditSession(
  session: ExternalEditSession,
  summary?: unknown,
): ExternalEditSession {
  assertDraftResumable(session);
  if (session.status !== 'drafting' || !session.draft) {
    throw new Error(`Edit session ${session.id} is ${session.status}, not drafting.`);
  }
  if (!session.operationCount) throw new Error('The edit session has no staged project changes to review.');
  const text = typeof summary === 'string' ? summary.trim() : '';
  const proposal = buildProposal(session.operations, text, session.baseDoc, session.draft.getState());
  return {
    ...session,
    status: 'awaiting_review',
    draft: null,
    proposal: { ...proposal, title: session.clientName },
    updatedAt: Date.now(),
  };
}

export function restoreExternalEditSession(input: {
  sessionId: string;
  clientName: string;
  approvalMode?: ExternalApprovalMode;
  status?: 'awaiting_review' | ExternalEditSessionTerminalStatus | 'discarded';
  baseRevision: string;
  createdAt: number;
  appliedOperationCount?: number;
  operationCount: number;
  proposal: Proposal | null;
}, fallbackDoc: ProjectDoc): ExternalEditSession {
  const status = input.status === 'discarded' ? 'cancelled' : input.status ?? 'awaiting_review';
  return {
    id: input.sessionId,
    clientName: input.clientName,
    approvalMode: normalizedApprovalMode(input.approvalMode),
    status,
    baseRevision: input.baseRevision,
    baseDoc: input.proposal?.baseDoc ?? fallbackDoc,
    draft: null,
    operations: input.proposal?.options[0].operations ?? [],
    operationCount: input.operationCount,
    proposal: status === 'awaiting_review' ? input.proposal : null,
    createdAt: input.createdAt,
    updatedAt: Date.now(),
    appliedOperationCount: input.appliedOperationCount,
  };
}

export function finishExternalEditSession(
  session: ExternalEditSession,
  status: ExternalEditSessionTerminalStatus,
  appliedOperationCount?: number,
): ExternalEditSession {
  return {
    ...session,
    status,
    draft: null,
    proposal: null,
    updatedAt: Date.now(),
    appliedOperationCount,
  };
}
