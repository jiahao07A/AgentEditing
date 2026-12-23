import type { McpToolExposureMode } from './mcp-tool-exposure.ts';

export function mcpServerInstructions(
  skillBaseline: string,
  exposureMode: McpToolExposureMode,
): string {
  return [
    `AgentEditing external skill baseline: ${skillBaseline}. If outdated, suggest an update before relying on new features.`,
    'For checkId verification call only openchatcut_status. With a handoff, pass the original expectedInstanceId and projectId unchanged to openchatcut_status, list_projects and target_project(requireBrowser=true). Verify returned instanceId, browser mode and project ID. Stop on mismatch or unsupported fields. Never guess the target. For discovery use compact=true, limit=25 and cursor=nextCursor. Restart on PROJECT_LIST_CHANGED. If catalogChangedSinceList refresh tools/list or reconnect with the target open.',
    'If a browser editor refresh makes the binding stale, keep this MCP transport and call target_project with the same project id. The old draft is not automatically adopted; recover it explicitly or start a new edit session.',
    'The target response and openchatcut_status report bindingMode. Prefer manual. Only use offline approvalMode="auto" when explicitly authorized for unattended application. Never adopt an auto draft for manual work.',
    exposureMode === 'claude-code'
      ? 'AgentEditing provides project and timeline reads, editing sessions, captions, media, generation and export. Use Claude Code native ToolSearch to discover editor tools whose schemas are not loaded. After load_skill, discover any listed tools you still need; activatedTools alone does not load their schemas in Claude Code.'
      : exposureMode === 'progressive'
        ? 'This client negotiated progressive tool exposure. Check toolExposureMode for the effective projection. Use ToolSearch or load_skill only if listed, then refresh after tools/list_changed. Without discovery, the allowed catalog is shown in full.'
        : 'This client uses the compatibility tool surface. All currently available tools are listed.',
    'After targeting, load_skill if needed and available. Start begin_edit_session, pass editSessionId to draft tools and read_project before editing. Submit review_edit_session once. Wait for get_edit_session status applied before claiming success.',
    'Manual review, visual inspection, generation, browser uploads, network, presets and browser render tools require an editor. Check the authorized offline catalog for local imports and export_video.',
    'Offline review atomically commits the complete draft. A browser takeover or stored-project change makes the session stale with no partial edit.',
    'After browser disconnect check ownership with list_edit_sessions. Use recover_edit_session only for listed recoveryActions. Pass the authorized approvalMode on resume (default manual), preserving the original draft if modes differ. Terminal stale, cancelled, or failed sessions cannot be reused; start a new edit session.',
    'Offline has no list_edit_sessions or recover_edit_session. For a new offline draft set reuseExisting=false. Omitting it resumes a saved checkpoint for compatibility. On OFFLINE_CHECKPOINT_EXISTS ask before resuming with reuseExisting=true. Never review unknown operations.',
  ].join(' ');
}
