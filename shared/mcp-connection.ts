import type { HandoffTask } from './codex-handoff';

export const installedMcpVariable = 'AGENTEDITING_OPENCHATCUT_TOKEN';
export const devMcpVariable = 'AGENTEDITING_DEV_MCP_TOKEN';

export type Registration = 'missing' | 'matching' | 'different' | 'disabled' | 'unknown';
export type Credential = 'missing' | 'matching' | 'different' | 'unknown';
export interface CodexReport {
  version: string | null;
  cli: boolean;
  customHome: boolean;
  configHome: string;
  global: Registration;
  workspace: Registration;
  variable: string | null;
  globalVariable: string | null;
  blockedTools: string[];
  userCredential: Credential;
  processCredential: Credential;
  action: 'initialize' | 'register' | 'credential' | 'none';
  canUndo: boolean;
  revision: string;
  workspaceRevision?: string;
  workspaceHeaderHelper?: boolean;
}
export interface ConnectionProbe {
  ready: boolean;
  editorId?: string;
  toolCount?: number;
  instanceId?: string;
  online?: boolean;
  manualReviewAvailable?: boolean;
  error?: 'auth' | 'session' | 'busy' | 'unreachable';
}
export interface ConnectionCheck {
  handle: string;
  checkId: string;
  expiresAt: number;
}

const commonTools = ['openchatcut_status', 'list_projects', 'target_project', 'begin_edit_session',
  'read_project', 'get_edit_session', 'discard_edit_session'];
const handoffTools: Record<HandoffTask, string[]> = {
  check: ['openchatcut_status'],
  inspect: [...commonTools, 'read_timeline'],
  custom: [...commonTools, 'review_edit_session'],
  broll: [...commonTools, 'review_edit_session', 'load_skill', 'read_timeline', 'search_media',
    'view_asset_frames', 'edit_item', 'view_timeline_frames'],
};
export const requiredHandoffTools = [...new Set(Object.values(handoffTools).flat())];
export function blockedHandoffTools(report: CodexReport | undefined, task: HandoffTask): string[] {
  return report?.blockedTools?.filter(name => handoffTools[task].includes(name)) ?? [];
}

// Registration cannot establish that a running Codex inherited the credential.
// A callback cannot override a known configuration conflict either.
export function codexLaunchIssue(
  report: CodexReport | undefined, workspace: string | undefined, task: HandoffTask, verified: boolean,
): string | null {
  const checking = task === 'check';
  if (!report) return '请先完成配置检测。';
  const state = workspace ? report.workspace : report.global;
  // A status-only check can be opened before setup, without sharing a project.
  // A known wrong endpoint or disabled entry must still block the check itself.
  if (report.cli && ((!checking && state === 'missing') || state === 'disabled' || state === 'different')) {
    return '请先配置或修复选定工作区的 Codex 连接，再重新检测。';
  }
  if (report.userCredential === 'different') return '用户凭据冲突，请先核对当前实例。';
  if (blockedHandoffTools(report, task).length) {
    return '请检查 Codex 的工具权限。';
  }
  if (!checking && !verified) {
    return '请先选择“检查连接”，在目标 Codex 中发送一次性检查指令。';
  }
  if (!checking && state !== 'matching') {
    return '无法核实新对话的配置，请复制指令到刚才验证的对话中继续。';
  }
  return null;
}
