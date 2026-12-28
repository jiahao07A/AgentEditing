import type { ProjectDoc } from '../editor/types';
import type { ProjectSaveResult } from '../persist/projectStoreCoordinators';
import type { AgentHookState } from './useAgentState';
import type { EditorCommands } from '../editor/storeCommands';

export function publishEditorDoc(commands: EditorCommands, before: ProjectDoc, after: ProjectDoc): boolean {
  if (commands.publishDoc) return commands.publishDoc(before, after);
  commands.applyDoc(after);
  return true;
}

export function editorStillOpen(state: AgentHookState, projectId: string) {
  const epoch = state.hydrationEpochRef?.current;
  const editor = state.ctxRef.current;
  return () => {
    const active = state.ctxRef.current;
    return state.hydrationEpochRef?.current === epoch && active.commands.isMounted?.() !== false &&
      (active.getProjectId ? active.getProjectId() === projectId : active === editor);
  };
}

interface ProposalDocumentCommit {
  actions?: import('../editor/store').AnyAction[];
  projectId: string;
  before: ProjectDoc;
  result: ProjectDoc;
  versionLabel: string;
  signal?: AbortSignal;
}

interface ProposalCommitAdapter {
  saveVersion(projectId: string, label: string, doc: ProjectDoc): Promise<unknown>;
  saveDoc(projectId: string, doc: ProjectDoc): Promise<ProjectSaveResult>;
  /** A detached editor can no longer supply the original project's live document. */
  getDoc(): ProjectDoc | null;
  isCurrent(): boolean;
  waitForEdits?(): Promise<void> | undefined;
  publish?(): boolean | void;
  stage?(): Promise<void>;
  deferConfirmation?: boolean;
}

type ProposalDocumentCommitResult =
  | { status: 'saved'; save: ProjectSaveResult; broll?: Awaited<ReturnType<typeof import('./broll/commit').prepareWrite>> }
  | { status: 'stale' | 'cancelled' | 'save-failed' | 'restore-failed' };

/** Save the pre-edit version and restore newer live edits if a write is interrupted. */
const activeBrollCommits = new Set<string>();

export async function commitProposalDocument(
  input: ProposalDocumentCommit,
  adapter: ProposalCommitAdapter,
): Promise<ProposalDocumentCommitResult> {
  if (!input.actions?.some((a) => a.type === 'tl.broll')) return commitOnce(input, adapter);
  if (activeBrollCommits.has(input.projectId)) throw Error('配片正在保存，禁止重复提交');
  activeBrollCommits.add(input.projectId);
  try {
    return await commitOnce(input, adapter);
  } finally {
    activeBrollCommits.delete(input.projectId);
  }
}

async function commitOnce(
  input: ProposalDocumentCommit,
  adapter: ProposalCommitAdapter,
): Promise<ProposalDocumentCommitResult> {
  const interrupted = (): 'stale' | 'cancelled' | null => input.signal?.aborted
    ? 'cancelled'
    : adapter.isCurrent() ? null : 'stale';
  let pending: Promise<void> | undefined;
  while ((pending = adapter.waitForEdits?.())) await pending;
  const beforePrepare = interrupted();
  if (beforePrepare) return { status: beforePrepare };
  const broll = input.actions?.some(a => a.type === 'tl.broll')
    ? await (await import('./broll/commit')).prepareWrite(input.projectId,input.before,input.result,input.actions)
    : undefined;
  if (!broll) await adapter.saveVersion(input.projectId, input.versionLabel, input.before);
  while ((pending = adapter.waitForEdits?.())) await pending;
  const beforeStage = interrupted();
  if (beforeStage) return { status: beforeStage };
  if (adapter.stage) {
    await adapter.stage();
    while ((pending = adapter.waitForEdits?.())) await pending;
    const beforeSave = interrupted();
    if (beforeSave) return { status: beforeSave };
  }
  if (broll) await broll.check();
  while ((pending = adapter.waitForEdits?.())) await pending;
  const beforeWrite = interrupted();
  if (beforeWrite) return { status: beforeWrite };
  broll?.begin();
  let save: ProjectSaveResult;
  try {
    save = await adapter.saveDoc(input.projectId, input.result);
  } catch (error) {
    if (!broll) throw error;
    save = { projectId: input.projectId, saved: false, status: 'failed', revision: 0,
      epoch: 0, indexUpdated: false, error };
  }
  if (broll) {
    // A lost save acknowledgement is reconciled by reading both the document
    // and its recovery point. Never run these placements a second time.
    if (!await broll.verify()) return { status:'save-failed' };
    if (!save.saved) save={...save,status:'saved',saved:true};
  } else if (!save.saved) return { status: 'save-failed' };
  while ((pending = adapter.waitForEdits?.())) await pending;
  const afterSave = interrupted() ?? (adapter.publish?.() === false ? 'stale' : null);
  if (afterSave) {
    const live = adapter.getDoc();
    if (!live) return { status: 'restore-failed' };
    const restored = await adapter.saveDoc(input.projectId, live).catch(() => null);
    await broll?.reconcileRollback();
    return { status: restored?.saved ? afterSave : 'restore-failed' };
  }
  if (adapter.deferConfirmation && broll) return { status: 'saved', save, broll };
  broll?.confirmed();
  return { status: 'saved', save };
}
