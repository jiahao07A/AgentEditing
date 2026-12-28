import type { ProjectDoc } from '../editor/types';
import { replayActions, type DraftEngine } from '../editor/store';
import { saveProject } from '../persist/projectStore';
import { clearProposal, saveProposal, settleProposal } from '../persist/proposalStore';
import type { AgentContext } from './context';
import { PROVIDER } from './providerConfig';
import type { AgentRetryOptions } from './agent-session';
import {
  buildProposal,
  replayReviewedOperations,
  type Operation,
  type Proposal,
} from './proposal';
import { appendAgentChange, createAgentChangeSession, extendAgentChangeSession } from './changeLog';
import { revisionOf } from './external-edit-session';
import { settleServerRun } from './serverRunSettleClient';
import type { AgentRunStatus } from '../persist/agentRuntimeStore';
import type { AgentHookState } from './useAgentState';
import { commitProposalDocument, editorStillOpen, publishEditorDoc } from './proposal-commit';

export type AgentSendOptions = AgentRetryOptions;
export type AgentSend = (text: string, opts?: AgentSendOptions) => Promise<void>;

export interface AgentTurn {
  state: AgentHookState;
  projectId: string;
  trimmed: string;
  retryOptions: AgentRetryOptions;
  askOnly: boolean;
  baseDoc: ProjectDoc;
  proposalBaseDoc: ProjectDoc;
  draft: DraftEngine;
  draftCtx: AgentContext;
  ops: Operation[];
  persistentOps: Operation[];
  persistentBeforeDoc: ProjectDoc | null;
  /** Only contiguous Agent landings share a rollback snapshot. */
  runSessionId: string | null;
  lastLanding?: ProjectDoc;
  /** Auto-apply: timeline edits land after each tool call instead of becoming a proposal. */
  liveEdits: boolean;
  /** An automatic replay conflict is terminal, unlike a transient save failure. */
  landingConflict?: string;
  persistentSnapshot: Promise<void>;
  persistentSaveError: unknown;
  draftInvalidated: boolean;
  assistantText: string;
  completionStatus: AgentRunStatus;
  runtimeErrorShown: boolean;
  toolCallCount: number;
  runId: string;
  abortController: AbortController;
}

export function draftContext(ctx: AgentContext, draft: DraftEngine): AgentContext {
  return {
    commands: draft.commands,
    getState: draft.getState,
    getDoc: draft.getDoc,
    getCreativeMode: ctx.getCreativeMode,
    setCreativeMode: ctx.setCreativeMode,
    templates: ctx.templates,
    audio: ctx.audio,
    getProjectId: ctx.getProjectId,
    openProject: ctx.openProject,
    onProjectRenamed: ctx.onProjectRenamed,
    getUndoTarget: ctx.getUndoTarget,
    getRedoTarget: ctx.getRedoTarget,
    // Approval mode keeps provider routing and the mode-aware prompt aligned;
    // offline media sources keep pool reachability checks accurate while drafting.
    getApprovalMode: ctx.getApprovalMode,
    getOfflineMediaSrcs: ctx.getOfflineMediaSrcs,
  };
}
export function statusAfterMaxToolTurns(status: AgentRunStatus): AgentRunStatus {
  return status === 'awaiting_user' ? 'completed' : status;
}




function showRunError(turn: AgentTurn, text: string): void {
  turn.completionStatus = 'failed';
  turn.state.setMessages((messages) => [...messages, { role: 'error', text }]);
}


export async function commitPersistentOperations(
  turn: AgentTurn,
  persist: typeof saveProject = saveProject,
): Promise<boolean> {
  if (turn.abortController.signal.aborted || turn.landingConflict) return false;
  await turn.persistentSnapshot;
  if (turn.abortController.signal.aborted) return false;
  if (turn.persistentSaveError) {
    showRunError(turn, '无法创建修改前版本，Agent 改动未应用。请检查本地存储后重试。');
    return false;
  }
  turn.state.llmProviderRef.current = PROVIDER;
  if (!turn.persistentOps.length) return true;
  // Pool imports are additive, so they land on whatever the project is now — called after
  // every tool that imported something, not once at the end of the run.
  const landed = await landOperations(turn, turn.persistentOps, persist);
  if (!landed) return false;
  turn.persistentOps = [];
  return true;
}

/**
 * Auto-apply mode: the timeline edits recorded so far land now, the way a proposal would
 * have been applied at the end of the run, so the user watches the tracks change as the
 * agent works. The returned document is the new base for the draft and the proposal.
 */
export async function landProposedOperations(
  turn: AgentTurn,
  persist: typeof saveProject = saveProject,
): Promise<ProjectDoc | null> {
  if (!turn.ops.length || turn.abortController.signal.aborted || turn.landingConflict) return null;
  const operations = turn.ops;
  const landed = await landOperations(turn, operations, persist, turn.proposalBaseDoc);
  if (!landed) return null;
  turn.ops = [];
  // Each operation came from one tool call; those calls are settled, not pending.
  turn.toolCallCount = Math.max(0, turn.toolCallCount - operations.length);
  turn.proposalBaseDoc = landed;
  return landed;
}

/**
 * Recheck timeline targets on each save attempt. Pool additions are independent.
 * If a concurrent edit landed while saving, restore it before trying again.
 */
async function landOperations(
  turn: AgentTurn,
  operations: readonly Operation[],
  persist: typeof saveProject,
  reviewedBase?: ProjectDoc,
): Promise<ProjectDoc | null> {
  const actions = operations.flatMap((operation) => operation.actions);
  const editorOpen = editorStillOpen(turn.state, turn.projectId);
  if (!editorOpen()) return null;
  let pending: Promise<void> | undefined;
  const waitForEdits = () => editorOpen() ? turn.state.ctxRef.current.commands.waitForPendingEdits?.() : undefined;
  const replay = (current: ProjectDoc) => {
    if (!reviewedBase) return replayActions(current, actions);
    try {
      return replayReviewedOperations(operations, reviewedBase, current).result;
    } catch (error) {
      turn.liveEdits = false;
      turn.landingConflict = error instanceof Error ? error.message : '工程内容已变化，未应用本次编辑。';
      showRunError(turn, turn.landingConflict);
      throw error;
    }
  };
  if (actions.some(a => a.type === 'tl.broll')) {
    const before = turn.state.ctxRef.current.getDoc();
    const result = replay(before);
    const outcome = await commitProposalDocument({
      projectId: turn.projectId, before, result, actions, versionLabel: '口播配片前',
      signal: turn.abortController.signal,
    }, {
      saveVersion: async () => { throw Error('缺少配片回撤检查'); },
      saveDoc: persist,
      getDoc: () => editorOpen() ? turn.state.ctxRef.current.getDoc() : null,
      isCurrent: () => editorOpen() && turn.state.ctxRef.current.getDoc() === before,
      waitForEdits,
      publish: () => {
        if (!publishEditorDoc(turn.state.ctxRef.current.commands, before, result)) return false;
        recordRunSession(turn, operations, before, result);
        return true;
      },
    });
    if (!editorOpen()) return null;
    if (outcome.status === 'save-failed' && !turn.abortController.signal.aborted &&
        turn.state.ctxRef.current.getDoc() === before) {
      // The checkpoint read confirmed the baseline. Keep the original actions
      // for the standard approval handoff, never auto-replay them on completion.
      turn.liveEdits = false;
      turn.state.setMessages((messages) => [...messages, {
        role: 'error', text: '配片尚未写入，请检查存储后在提案中重新选择镜头并应用。',
      }]);
      return null;
    }
    if (outcome.status !== 'saved') throw Error('配片保存未确认，请检查当前工程');
    return result;
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    while ((pending = waitForEdits())) await pending;
    if (!editorOpen()) return null;
    const currentDoc = turn.state.ctxRef.current.getDoc();
    const afterDoc = replay(currentDoc);
    // Everything is already there (a resumed run replaying its own landings).
    if (afterDoc === currentDoc) return currentDoc;
    const saved = await persist(turn.projectId, afterDoc).catch(() => null);
    while ((pending = waitForEdits())) await pending;
    if (!editorOpen()) return null;
    if (!saved?.saved) {
      showRunError(turn, '无法保存工程，Agent 改动未应用。请检查本地存储后重试。');
      return null;
    }
    const liveDoc = turn.state.ctxRef.current.getDoc();
    if (turn.abortController.signal.aborted || liveDoc !== currentDoc ||
        !publishEditorDoc(turn.state.ctxRef.current.commands, currentDoc, afterDoc)) {
      const restored = await persist(turn.projectId, liveDoc).catch(() => null);
      if (!editorOpen()) return null;
      if (!restored?.saved) {
        turn.liveEdits = false;
        turn.landingConflict = '工程存储恢复失败，已停止自动应用。磁盘内容可能与当前画面不一致，请先保留当前编辑并核对保存状态。';
        showRunError(turn, turn.landingConflict);
        return null;
      }
      if (turn.abortController.signal.aborted) return null;
      continue;
    }
    recordRunSession(turn, operations, currentDoc, afterDoc);
    return afterDoc;
  }
  showRunError(turn, '保存期间工程持续发生其他修改，Agent 改动暂未应用；请稍后重试。');
  return null;
}

function recordRunSession(
  turn: AgentTurn,
  operations: readonly Operation[],
  beforeDoc: ProjectDoc,
  afterDoc: ProjectDoc,
): void {
  const id = turn.runSessionId;
  const previous = turn.lastLanding;
  turn.lastLanding = afterDoc;
  if (id && previous && (previous === beforeDoc || revisionOf(previous) === revisionOf(beforeDoc))) {
    turn.state.setChangeLog((current) => current.map((session) => (
      session.id === id ? extendAgentChangeSession(session, operations, afterDoc) : session
    )));
    return;
  }
  const session = createAgentChangeSession(
    turn.assistantText || RUN_SESSION_PLACEHOLDER, operations, beforeDoc, afterDoc, true,
  );
  turn.runSessionId = session.id;
  // A manual edit between calls is a rollback boundary. Closing the earlier
  // row leaves the user's edit in the new snapshot if the next call is undone.
  turn.state.setChangeLog((current) => appendAgentChange(id ? current.map(row =>
    row.id === id && row.summary === RUN_SESSION_PLACEHOLDER ? { ...row, summary: 'Agent 修改' } : row
  ) : current, session));
}

const RUN_SESSION_PLACEHOLDER = 'Agent 修改（进行中）';

/** The run is over: the row it grew during the run gets the model's own summary. */
export function finalizeRunSession(turn: AgentTurn): void {
  const id = turn.runSessionId;
  const summary = turn.assistantText.trim();
  if (!id || !summary) return;
  turn.state.setChangeLog((current) => current.map((session) => (
    session.id === id && session.summary === RUN_SESSION_PLACEHOLDER ? { ...session, summary } : session
  )));
}

export async function discardUnexposedProposal(projectId: string, proposal: Proposal): Promise<void> {
  await settleProposal(projectId, proposal, 'stale');
  await clearProposal(projectId, proposal.id);
}
export function exposePendingProposal(turn: AgentTurn, proposal: Proposal): void {
  turn.completionStatus = 'waiting_approval';
  turn.state.setProposalStale(false);
  turn.state.setProposal(proposal);
}


export async function createPendingProposal(
  turn: AgentTurn,
  persist: typeof saveProposal = saveProposal,
  expose = true,
): Promise<Proposal | null> {
  if (turn.abortController.signal.aborted || turn.completionStatus === 'failed' || !turn.ops.length) {
    return null;
  }
  if (turn.draftInvalidated) {
    showRunError(turn, '生成期间工程发生了其他修改；素材已保存到媒体池，请重新发送落轨请求。');
    return null;
  }
  if (!turn.runId) return null;
  const proposal = buildProposal(
    turn.ops, turn.assistantText, turn.proposalBaseDoc, turn.draft.getState(), turn.runId,
  );
  await persist(turn.projectId, proposal);
  if (turn.abortController.signal.aborted) {
    await discardUnexposedProposal(turn.projectId, proposal);
    return null;
  }
  try {
    await settleServerRun(turn.projectId, turn.runId, {
      status: 'waiting_approval',
      proposalId: proposal.id,
      proposalRuntimeStatus: 'created',
    });
  } catch (error) {
    await discardUnexposedProposal(turn.projectId, proposal);
    throw error;
  }
  if (turn.abortController.signal.aborted) {
    await discardUnexposedProposal(turn.projectId, proposal);
    return null;
  }
  if (expose) exposePendingProposal(turn, proposal);
  return proposal;
}



