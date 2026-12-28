import type { ProjectDoc } from '../editor/types';
import { replayActions } from '../editor/store';
import type { StoredExternalProposal } from '../persist/externalProposalStore';
import type { ExternalBridgePersistence } from './external-proposal-apply';
import {
  isExternalEditSessionStale,
  rebaseExternalEditSession,
  restoreDraftingExternalEditSession,
  restoreExternalEditSession,
  type ExternalEditSession,
} from './external-edit-session';
import { storedExternalSession } from './external-bridge-session';
import {
  ExternalSessionRunLedger,
  type ExternalToolExecutor,
} from './external-run-ledger';
import { isProposalStale, type Proposal } from './proposal';
import { brollRestartRequired } from './broll/task';

interface HydratedExternalSession {
  readonly session: ExternalEditSession;
  readonly run: ExternalSessionRunLedger | null;
}

export interface ExternalBridgeHydrationInput {
  readonly pending: StoredExternalProposal | null;
  readonly projectId: string;
  readonly currentDoc: ProjectDoc;
  readonly checkCurrent: () => void;
  readonly save: ExternalBridgePersistence['saveExternalProposal'];
  readonly executeTool: ExternalToolExecutor;
  readonly install: (hydrated: HydratedExternalSession) => void;
  readonly publish: (snapshot: { proposal: Proposal | null; stale: boolean }) => void;
}

async function markDraftStale(input: ExternalBridgeHydrationInput): Promise<void> {
  const { pending } = input;
  if (!pending) return;
  const stale = restoreExternalEditSession({ ...pending, status: 'stale' }, input.currentDoc);
  input.checkCurrent();
  await input.save(input.projectId, storedExternalSession(stale, 'stale', undefined, pending.agentRunId));
  input.checkCurrent();
  input.install({ session: stale, run: null });
  input.publish({ proposal: null, stale: true });
}

function replayCheckpoint(
  input: ExternalBridgeHydrationInput,
  pending: StoredExternalProposal,
): ProjectDoc | null {
  try {
    return replayActions(
      input.currentDoc,
      pending.draftCheckpoint?.operations.flatMap((operation) => operation.actions) ?? [],
    );
  } catch {
    return null;
  }
}

/** Own the resumed lease only after the editor has accepted its session.
 * Disconnect on every failed handoff, including a failed rebase checkpoint. */
async function installRecovered(
  input: ExternalBridgeHydrationInput,
  session: ExternalEditSession,
  run: ExternalSessionRunLedger | null,
  rebased = false,
): Promise<void> {
  try {
    input.checkCurrent();
    if (run) {
      await run.cancelPendingApprovalsOnHydration();
      input.checkCurrent();
      if (rebased) {
        await input.save(input.projectId, storedExternalSession(session, 'drafting', undefined, run.runId));
        input.checkCurrent();
      }
    }
    input.install({ session, run });
  } catch (error) {
    await run?.disconnect();
    throw error;
  }
  const proposal = session.status === 'awaiting_review' ? session.proposal : null;
  const stale = !!session.brollRestartRequired || !!(proposal && isProposalStale(proposal, input.currentDoc));
  input.publish({ proposal, stale });
}

async function hydrateDrafting(input: ExternalBridgeHydrationInput): Promise<void> {
  const { pending } = input;
  if (!pending || pending.status !== 'drafting'
      || !pending.draftCheckpoint || !pending.agentRunId) {
    throw new Error('Stored drafting checkpoint is incomplete.');
  }
  let session = restoreDraftingExternalEditSession(pending.draftCheckpoint, input.currentDoc);
  let rebased = false;
  // A restricted draft is retained for inspection and explicit discard only.
  // Its original shot evidence cannot be restored by replaying editor actions.
  if (!session.brollRestartRequired && isExternalEditSessionStale(session, input.currentDoc)) {
    // A changed document supplies the current tab, not the original target.
    // A legacy checkpoint without that identity is safe on an exact revision
    // (below), but cannot safely rebase a populated draft.
    const next = rebaseExternalEditSession(session, input.currentDoc);
    if (!next) {
      await markDraftStale(input);
      return;
    }
    session = next;
    rebased = true;
  } else if (!session.brollRestartRequired) {
    const replayed = replayCheckpoint(input, pending);
    if (!replayed || JSON.stringify(replayed) !== JSON.stringify(pending.draftCheckpoint.draftDoc)) {
      await markDraftStale(input);
      return;
    }
  }
  const run = await ExternalSessionRunLedger.resume(
    input.projectId,
    pending.agentRunId,
    input.executeTool,
  );
  if (!run) {
    // A rebase is only an offer to keep the draft; without its run ledger the
    // draft fails closed exactly as an unrebased stale draft would.
    if (rebased) {
      await markDraftStale(input);
      return;
    }
    throw new Error('Drafting Agent run is unavailable or active in another editor.');
  }
  await installRecovered(input, session, run, rebased);
}

export async function hydrateStoredExternalBridge(input: ExternalBridgeHydrationInput): Promise<void> {
  input.checkCurrent();
  const { pending } = input;
  if (!pending) {
    input.publish({ proposal: null, stale: false });
    return;
  }
  if (pending.status === 'drafting') {
    await hydrateDrafting(input);
    return;
  }
  const session = restoreExternalEditSession({
    sessionId: pending.sessionId,
    clientName: pending.clientName,
    // Only the original, still-live review call may approve automatically.
    // A recovered checkpoint cannot tell a crash from a cancelled write.
    approvalMode: pending.status === 'awaiting_review' ? 'manual' : pending.approvalMode,
    status: pending.status,
    baseRevision: pending.baseRevision,
    createdAt: pending.createdAt,
    appliedOperationCount: pending.appliedOperationCount,
    operationCount: pending.operationCount,
    proposal: pending.proposal,
  }, input.currentDoc);
  const runId = session.status === 'awaiting_review'
    ? pending.agentRunId ?? session.proposal?.agentRunId
    : undefined;
  const run = runId
    ? await ExternalSessionRunLedger.resume(input.projectId, runId, input.executeTool)
    : null;
  if (runId && !run) {
    throw new Error('External proposal is active in another editor or no longer resumable.');
  }
  if (session.proposal && brollRestartRequired(input.projectId, session.proposal, session.id)) {
    session.brollRestartRequired = true;
  }
  await installRecovered(input, session, run);
}
