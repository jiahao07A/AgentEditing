import { cancelOwner, taskFor } from './broll/task';
import { useCallback, useRef } from 'react';
import type { ProjectDoc } from '../editor/types';
import {
  clearProposal,
  markProposalApplying,
  settleProposal,
  type ProposalSettlementOutcome,
} from '../persist/proposalStore';
import { saveAutomaticVersion } from '../persist/versionStore';
import { saveProject } from '../persist/projectStore';
import { appendAgentChange, createAgentChangeSession } from './changeLog';
import { isBrollProposal, isProposalStale, replayProposalSelection, type Operation, type Proposal } from './proposal';
import { appendRejectedProposal } from './agent-session';
import { recordProposalOutcome } from './useAgentPersistence';
import type { AgentSend } from './useAgentRun';
import type { AgentHookState } from './useAgentState';
import {
  clearStoredServerRun,
} from './serverRunSessionStorage';
import { settleServerRun } from './serverRunSettleClient';
import { commitProposalDocument, editorStillOpen, publishEditorDoc } from './proposal-commit';

export interface ProposalPersistence {
  readonly saveVersion: typeof saveAutomaticVersion;
  readonly saveDoc: typeof saveProject;
  readonly markApplying: typeof markProposalApplying;
  readonly settle: typeof settleProposal;
  readonly clear: typeof clearProposal;
}

const DEFAULT_PROPOSAL_PERSISTENCE: ProposalPersistence = {
  saveVersion: saveAutomaticVersion,
  saveDoc: saveProject,
  markApplying: markProposalApplying,
  settle: settleProposal,
  clear: clearProposal,
};

const OUTCOME_STATUS: Record<ProposalSettlementOutcome, {
  runtime: 'applied' | 'rejected' | 'stale' | 'reproposed';
  final: 'completed' | 'aborted' | 'waiting_approval';
  summary: string;
}> = {
  applied: { runtime: 'applied', final: 'completed', summary: 'proposal applied' },
  rejected: { runtime: 'rejected', final: 'aborted', summary: 'proposal rejected' },
  stale: { runtime: 'stale', final: 'aborted', summary: 'proposal became stale' },
  reproposed: { runtime: 'reproposed', final: 'aborted', summary: 'proposal replaced' },
};

function showProposalError(state: AgentHookState, text: string): void {
  state.setMessages((current) => [...current, { role: 'error', text }]);
}

async function settleAndRecord(
  projectId: string,
  proposal: Proposal,
  outcome: ProposalSettlementOutcome,
  persistence: ProposalPersistence,
): Promise<void> {
  await persistence.settle(projectId, proposal, outcome);
  const status = OUTCOME_STATUS[outcome];
  await recordProposalOutcome(projectId, proposal, status.runtime, status.final, status.summary);
}

function commitAppliedUi(
  state: AgentHookState,
  proposal: Proposal,
  chosen: Proposal['options'][number]['operations'],
  currentDoc: ProjectDoc,
  result: ProjectDoc,
): boolean {
  if (!publishEditorDoc(state.ctxRef.current.commands, currentDoc, result)) return false;
  const session = createAgentChangeSession(proposal.summary, chosen, currentDoc, result);
  state.setChangeLog((current) => appendAgentChange(current, session));
  state.llmRef.current.push({
    role: 'user',
    content: `（已应用提案：${chosen.length}/${proposal.options[0].operations.length} 项操作。）`,
  });
  state.refreshEstimatedContextUsage();
  state.setProposalStale(false);
  state.proposalRef.current = null;
  state.setProposal(null);
  return true;
}

async function cleanupAppliedProposal(
  proposal: Proposal,
  operationCount: number,
  projectId: string,
  persistence: ProposalPersistence,
): Promise<string | null> {
  try {
    if (proposal.agentRunId && proposal.id) {
      await settleServerRun(projectId, proposal.agentRunId, {
        status: 'completed',
        proposalId: proposal.id,
        proposalRuntimeStatus: 'applied',
        summary: `applied ${operationCount} operations`,
      });
      clearStoredServerRun(projectId, proposal.agentRunId);
    }
  } catch {
    return '提案已应用，但运行记录尚未完成；重新打开工程时会继续恢复。';
  }
  try {
    await persistence.clear(projectId, proposal.id);
    return null;
  } catch {
    return '提案已应用，但恢复记录暂未清理；它已标记为不可重放。';
  }
}

async function persistSelectedProposal(
  state: AgentHookState,
  projectId: string,
  proposal: Proposal,
  currentDoc: ProjectDoc,
  result: ProjectDoc,
  persistence: ProposalPersistence,
  chosen: Operation[],
  editorOpen: () => boolean,
): Promise<boolean> {
  const ownsProposal = () => editorOpen() && state.proposalRef.current === proposal;
  const committed = await commitProposalDocument({
    actions: chosen.flatMap(op => op.actions),
    projectId, before: currentDoc, result, versionLabel: 'Agent 修改前',
  }, {
    saveVersion: persistence.saveVersion,
    saveDoc: persistence.saveDoc,
    getDoc: () => editorOpen() ? state.ctxRef.current.getDoc() : null,
    isCurrent: () => ownsProposal() && state.ctxRef.current.getDoc() === currentDoc,
    waitForEdits: () => editorOpen() ? state.ctxRef.current.commands.waitForPendingEdits?.() : undefined,
    stage: () => persistence.markApplying(projectId, proposal, result, chosen.length),
    publish: () => commitAppliedUi(state, proposal, chosen, currentDoc, result),
  });
  if (committed.status === 'stale') {
    await settleAndRecord(projectId, proposal, 'stale', persistence);
    if (ownsProposal()) state.setProposalStale(true);
    return false;
  }
  if (committed.status !== 'saved') throw new Error('project save or concurrent edit recovery failed');
  try {
    await persistence.settle(projectId, proposal, 'applied');
  } catch {
    if (editorOpen()) showProposalError(state, '提案已保存到工程，但恢复记录尚未完成；请重新打开工程确认。');
    return false;
  }
  return true;
}


export async function applySelectedProposal(
  state: AgentHookState,
  projectId: string,
  selected: Set<number>,
  persistence: ProposalPersistence = DEFAULT_PROPOSAL_PERSISTENCE,
): Promise<void> {
  const proposal = state.proposalRef.current;
  const editorOpen = editorStillOpen(state, projectId);
  if (!proposal || state.applyingProposalRef.current || state.hydratedRef?.current === false || !editorOpen()) return;
  state.applyingProposalRef.current = true;
  const currentDoc = state.ctxRef.current.getDoc();
  let chosen: Operation[];
  let result: ProjectDoc;
  try {
    // Inside the try: replaying a SUBSET (the user unchecked a prerequisite
    // operation) is the one step that can throw before any await, and doing it
    // outside left applyingProposalRef stuck true — every later apply in the
    // session would then silently no-op.
    ({ result, chosen } = replayProposalSelection(proposal, selected, currentDoc));
  } catch {
    state.applyingProposalRef.current = false;
    showProposalError(state, '所选操作无法应用（可能取消勾选了前置步骤），提案未改动工程。');
    return;
  }
  try {
    const persisted = await persistSelectedProposal(
      state, projectId, proposal, currentDoc, result, persistence, chosen, editorOpen,
    );
    if (!persisted) return;
    const warning = await cleanupAppliedProposal(
      proposal, chosen.length, projectId, persistence,
    );
    if (warning && editorOpen()) showProposalError(state, warning);
  } catch {
    if (editorOpen() && state.proposalRef.current === proposal) {
      showProposalError(state, '无法取得提案运行权限、保存工程或创建修改前版本，提案未应用。请重试。');
    }
  } finally {
    state.applyingProposalRef.current = false;
  }
}

function applyUnlessStale(
  state: AgentHookState,
  projectId: string,
  selected: Set<number>,
): void {
  const proposal = state.proposalRef.current;
  const editorOpen = editorStillOpen(state, projectId);
  if (!proposal || state.applyingProposalRef.current || state.hydratedRef?.current === false || !editorOpen()) return;
  if (isProposalStale(proposal, state.ctxRef.current.getDoc())) {
    state.setProposalStale(true);
    void settleAndRecord(projectId, proposal, 'stale', DEFAULT_PROPOSAL_PERSISTENCE)
      .catch(() => {
        if (editorOpen() && state.proposalRef.current === proposal)
          showProposalError(state, '无法持久化过期提案状态；提案不会被应用。');
      });
    return;
  }
  void applySelectedProposal(state, projectId, selected);
}

export async function replaceStaleProposal(
  state: AgentHookState,
  projectId: string,
  send: AgentSend,
  persistence: ProposalPersistence = DEFAULT_PROPOSAL_PERSISTENCE,
): Promise<void> {
  const previous = state.proposalRef.current;
  const editorOpen = editorStillOpen(state, projectId);
  if (!previous || !editorOpen() || state.applyingProposalRef.current || state.hydratedRef?.current === false) return;
  const broll = isBrollProposal(previous);
  const task = taskFor(projectId);
  const owned = task && task.owner === previous.agentRunId && !task.submitted ? task : undefined;
  state.applyingProposalRef.current = true;
  try {
    await settleAndRecord(projectId, previous, 'reproposed', persistence);
    await persistence.clear(projectId, previous.id);
  } catch {
    if (editorOpen()) showProposalError(state, '无法持久化提案替换状态，请重试。');
    return;
  } finally {
    state.applyingProposalRef.current = false;
  }
  const draft = owned && taskFor(projectId) === owned && !owned.submitted ? owned : undefined;
  if (draft) cancelOwner(projectId, draft.owner);
  if (!editorOpen() || state.proposalRef.current !== previous) return;
  state.setProposalStale(false);
  state.setProposal(null);
  state.proposalRef.current = null;
  if (broll) {
    // The new run derives time bounds, folder access and exclusions from the
    // user turn. A generic retry would silently lose those restrictions.
    if (!draft?.request?.trim() || draft.scope.gaps || draft.scope.replace || draft.scope.external ||
        draft.base.activeTimelineId !== state.ctxRef.current.getDoc().activeTimelineId || taskFor(projectId)) {
      showProposalError(state, '旧配片提案已结束。请重新指定当前时间线的配片范围和素材来源。');
      return;
    }
    await send(`工程已变化，请按原要求重新生成配片草案，先给我看。\n${draft.request}`);
    return;
  }
  await send('（工程在上一提案生成后发生了变化。请基于当前 <editor_state> 重新提出与上一提案等价的修改方案。）');
}

export async function rejectPendingProposal(
  state: AgentHookState,
  projectId: string,
  persistence: ProposalPersistence = DEFAULT_PROPOSAL_PERSISTENCE,
): Promise<void> {
  const previous = state.proposalRef.current;
  const editorOpen = editorStillOpen(state, projectId);
  if (!previous || !editorOpen() || state.applyingProposalRef.current || state.hydratedRef?.current === false) return;
  state.applyingProposalRef.current = true;
  try {
    await persistence.settle(projectId, previous, 'rejected');
  } catch {
    state.applyingProposalRef.current = false;
    if (editorOpen()) showProposalError(state, '无法持久化提案拒绝状态，提案未拒绝。请重试。');
    return;
  }
  if (previous.agentRunId) cancelOwner(projectId, previous.agentRunId);
  let warning: string | null = null;
  try {
    const status = OUTCOME_STATUS.rejected;
    await recordProposalOutcome(projectId, previous, status.runtime, status.final, status.summary);
    await persistence.clear(projectId, previous.id);
  } catch {
    warning = '提案已拒绝，但运行记录尚未完成；重新打开工程时会继续清理。';
  } finally {
    state.applyingProposalRef.current = false;
  }
  if (!editorOpen() || state.proposalRef.current !== previous) return;
  state.setProposalStale(false);
  state.llmRef.current = appendRejectedProposal(state.llmRef.current);
  state.refreshEstimatedContextUsage();
  state.proposalRef.current = null;
  state.setProposal(null);
  if (warning) showProposalError(state, warning);
}

export function useAgentProposalActions(
  state: AgentHookState,
  projectId: string,
  send: AgentSend,
) {
  const stateRef = useRef(state);
  stateRef.current = state;
  const applyProposal = useCallback((selected: Set<number>) => {
    applyUnlessStale(stateRef.current, projectId, selected);
  }, [projectId]);
  const forceApplyProposal = useCallback((selected: Set<number>) => {
    void applySelectedProposal(stateRef.current, projectId, selected);
  }, [projectId]);
  const reProposeStale = useCallback(() => {
    void replaceStaleProposal(stateRef.current, projectId, send);
  }, [projectId, send]);
  const rejectProposal = useCallback(() => {
    void rejectPendingProposal(stateRef.current, projectId);
  }, [projectId]);
  return { applyProposal, forceApplyProposal, reProposeStale, rejectProposal };
}
