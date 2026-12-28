import type { AgentContext } from './context';
import {
  assertDraftResumable,
  ExternalEditSessionOutcomeError,
  revisionOf,
  type ExternalEditSession,
  type ExternalEditSessionTerminalStatus,
} from './external-edit-session';
import { storedExternalSession } from './external-bridge-session';
import { isBrollProposal, isProposalStale, replayProposalSelection, type Proposal } from './proposal';
import type { ProjectDoc } from '../editor/types';
import { saveProject } from '../persist/projectStore';
import { saveAutomaticVersion } from '../persist/versionStore';
import { saveExternalProposal, type StoredExternalProposal } from '../persist/externalProposalStore';
import { sameStoredValue } from '../persist/sharedKvPending';
import { commitProposalDocument, publishEditorDoc } from './proposal-commit';

export interface ExternalBridgePersistence {
  saveProject: typeof saveProject;
  saveAutomaticVersion: typeof saveAutomaticVersion;
  saveExternalProposal: typeof saveExternalProposal;
  readExternalProposal?: (projectId: string) => Promise<StoredExternalProposal | null>;
}

export class UnconfirmedProposalPublicationError extends ExternalEditSessionOutcomeError {
  constructor() {
    super('failed', '提案终态无法核实。请重新打开工程核对，禁止重复执行。');
  }
}

interface CommitExternalProposalInput {
  readonly projectId: string;
  readonly session: ExternalEditSession;
  readonly proposal: Proposal;
  readonly selected: ReadonlySet<number>;
  readonly force: boolean;
  readonly exposeProposal: boolean;
  readonly signal?: AbortSignal;
  readonly context: AgentContext;
  readonly isCurrent?: () => boolean;
  readonly persistence: ExternalBridgePersistence;
  readonly publishStale: () => void;
  readonly markTerminal: (
    status: ExternalEditSessionTerminalStatus,
  ) => Promise<void>;
}

export type ExternalProposalCommitResult =
  | { readonly status: 'stale-exposed' }
  | {
    readonly status: 'committed';
    readonly result: ProjectDoc;
    readonly appliedOperationCount: number;
    readonly indexUpdated: boolean;
  };

function editorMounted(input: CommitExternalProposalInput): boolean {
  return input.isCurrent?.() !== false && input.context.commands.isMounted?.() !== false;
}

interface LiveApplyInterruption {
  readonly status: 'cancelled' | 'stale' | 'failed';
  readonly latestDoc: ProjectDoc;
}

function applyLiveResultIfCurrent(
  input: CommitExternalProposalInput,
  expectedRevision: string,
  result: ProjectDoc,
): LiveApplyInterruption | { rollback: () => boolean } {
  const latestDoc = input.context.getDoc();
  if (input.signal?.aborted) return { status: 'cancelled', latestDoc };
  if (revisionOf(latestDoc) !== expectedRevision) return { status: 'stale', latestDoc };
  try {
    const { commands } = input.context;
    if (commands.publishDocWithRollback) {
      const rollback = commands.publishDocWithRollback(latestDoc, result);
      return rollback ? { rollback } : { status: 'failed', latestDoc };
    }
    if (!publishEditorDoc(commands, latestDoc, result)) return { status: 'failed', latestDoc };
    return { rollback: () => input.context.getDoc() === result && publishEditorDoc(commands, result, latestDoc) };
  } catch {
    return { status: 'failed', latestDoc };
  }
}

async function restoreInterruptedApplyBeforePublication(
  input: CommitExternalProposalInput,
  interruption: LiveApplyInterruption,
): Promise<void> {
  const restored = await input.persistence.saveProject(input.projectId, interruption.latestDoc);
  if (restored.saved) {
    if (interruption.status === 'stale' && input.exposeProposal) input.publishStale();
    return;
  }
  await input.markTerminal('failed');
  throw new ExternalEditSessionOutcomeError(
    'failed',
    'The edited project could not be restored after its live commit was interrupted. Reload before continuing.',
  );
}

async function publishAppliedProposal(
  input: CommitExternalProposalInput,
  operationCount: number,
  rollback: () => boolean,
): Promise<void> {
  const applied = storedExternalSession(input.session, 'applied', operationCount);
  try {
    await input.persistence.saveExternalProposal(input.projectId, applied);
  } catch {
    const current = await input.persistence.readExternalProposal?.(input.projectId).catch(() => null);
    if (!current?.proposal || current.sessionId !== applied.sessionId || current.baseRevision !== applied.baseRevision
      || current.proposal.id !== input.proposal.id || current.operationCount !== applied.operationCount
      || !sameStoredValue(current.proposal.options, input.proposal.options)) {
      throw new UnconfirmedProposalPublicationError();
    }
    if (current.status === 'applied' && current.appliedOperationCount === operationCount) return;
    if (current.status !== 'awaiting_review') throw new UnconfirmedProposalPublicationError();
    let pending: Promise<void> | undefined;
    while ((pending = input.context.commands.waitForPendingEdits?.())) await pending;
    if (!editorMounted(input)) {
      throw new ExternalEditSessionOutcomeError('failed', 'The editor closed before proposal publication. Reopen the project to verify the recovery point.');
    }
    const rolledBack = rollback();
    const restored = await input.persistence.saveProject(input.projectId, input.context.getDoc());
    if (!restored.saved) {
      await input.markTerminal('failed');
      throw new ExternalEditSessionOutcomeError(
        'failed',
        'The proposal commit and project restoration both failed. Reload before continuing.',
      );
    }
    throw new ExternalEditSessionOutcomeError(
      'failed',
      rolledBack
        ? 'The proposal commit could not be published; the latest project was restored and the proposal remains pending.'
        : 'The proposal commit could not be published. Newer editor changes were preserved. Verify the project before retrying the pending proposal.',
    );
  }
}


export async function commitExternalProposal(
  input: CommitExternalProposalInput,
): Promise<ExternalProposalCommitResult> {
  assertDraftResumable(input.session);
  let pending: Promise<void> | undefined;
  while ((pending = input.context.commands.waitForPendingEdits?.())) await pending;
  if (!editorMounted(input)) throw new ExternalEditSessionOutcomeError('cancelled', 'The editor was closed.');
  const currentDoc = input.context.getDoc();
  if ((!input.force || isBrollProposal(input.proposal)) && isProposalStale(input.proposal, currentDoc)) {
    if (input.exposeProposal) {
      input.publishStale();
      return { status: 'stale-exposed' };
    }
    await input.markTerminal('stale');
    throw new ExternalEditSessionOutcomeError(
      'stale',
      `Edit session ${input.session.id} is stale; begin a new session.`,
    );
  }
  const { chosen, result } = replayProposalSelection(input.proposal, input.selected, currentDoc);
  const expectedRevision = revisionOf(currentDoc);
  const committed = await commitProposalDocument({
    actions: chosen.flatMap(op => op.actions),
    projectId: input.projectId,
    before: currentDoc,
    result,
    versionLabel: '外部 Agent 修改前',
    signal: input.signal,
  }, {
    deferConfirmation: true,
    saveVersion: input.persistence.saveAutomaticVersion,
    saveDoc: input.persistence.saveProject,
    getDoc: () => editorMounted(input) ? input.context.getDoc() : null,
    isCurrent: () => editorMounted(input) && revisionOf(input.context.getDoc()) === expectedRevision,
    waitForEdits: input.context.commands.waitForPendingEdits,
  });
  if (committed.status === 'save-failed') {
    throw new ExternalEditSessionOutcomeError(
      'failed',
      'The edited project could not be saved. The proposal remains pending.',
    );
  }
  if (committed.status === 'restore-failed') {
    if (editorMounted(input)) await input.markTerminal('failed');
    throw new ExternalEditSessionOutcomeError(
      'failed',
      'The edited project could not be restored after its live commit was interrupted. Reload before continuing.',
    );
  }
  if (committed.status !== 'saved') {
    if (!editorMounted(input)) throw new ExternalEditSessionOutcomeError('cancelled', 'The editor was closed.');
    if (committed.status === 'stale' && input.exposeProposal) {
      input.publishStale();
      return { status: 'stale-exposed' };
    }
    throw new ExternalEditSessionOutcomeError(
      committed.status,
      committed.status === 'cancelled'
        ? 'The apply was cancelled before its terminal commit was published; the proposal remains pending.'
        : `Edit session ${input.session.id} became stale while applying; the proposal remains pending.`,
    );
  }
  while ((pending = input.context.commands.waitForPendingEdits?.())) await pending;
  if (!editorMounted(input)) throw new ExternalEditSessionOutcomeError('failed', 'The editor closed before proposal publication. Reopen the project to verify the recovery point.');
  const publication = applyLiveResultIfCurrent(input, expectedRevision, result);
  if ('status' in publication) {
    const interruption = publication;
    try {
      await restoreInterruptedApplyBeforePublication(input, interruption);
    } finally {
      await committed.broll?.reconcileRollback();
    }
    if (interruption.status === 'stale' && input.exposeProposal) {
      return { status: 'stale-exposed' };
    }
    throw new ExternalEditSessionOutcomeError(
      interruption.status,
      interruption.status === 'cancelled'
        ? 'The apply was cancelled before its terminal commit was published; the proposal remains pending.'
        : interruption.status === 'stale'
          ? `Edit session ${input.session.id} became stale while applying; the proposal remains pending.`
          : 'The open editor could not apply the saved edit; the latest project was restored and the proposal remains pending.',
    );
  }
  try {
    await publishAppliedProposal(input, chosen.length, publication.rollback);
  } catch (error) {
    if (!(error instanceof UnconfirmedProposalPublicationError)) await committed.broll?.reconcileRollback();
    throw error;
  }
  committed.broll?.confirmed();
  return {
    status: 'committed', result,
    appliedOperationCount: chosen.length, indexUpdated: committed.save.indexUpdated,
  };
}
