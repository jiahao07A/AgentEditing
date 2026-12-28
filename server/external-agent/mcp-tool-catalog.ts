import { mcpInstanceId } from './mcp-checks.ts';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { isIsolatedDevProfile } from '../runtime-profile.ts';
import { ExternalEditorCallError, editorBindingMatches, editorBinding, connectedProjectIds, editorStatuses, registeredTools } from './broker.ts';
import { bindingMode } from './mcp-binding.ts';
import { MCP_CONTROL_TOOL_NAMES, MCP_CONTROL_TOOLS } from './mcp-controls.ts';
import { offlineExternalToolSchemas } from './offline-tools.ts';
import { mcpSessionStatus } from './mcp-session-status.ts';
import {
  effectiveExposureMode,
  mcpToolExposureStatus,
  mcpToolListDigest,
  projectMcpToolExposure,
} from './mcp-tool-exposure.ts';
import type { McpSession } from './mcp.ts';

/** The tool catalog a transport session advertises, split out of mcp.ts
 * (transport, binding and dispatch) to keep that file inside the 500-line
 * source gate. */

const PROJECT_SELECTOR = {
  type: 'string',
  description: 'AgentEditing project id. It must match the project bound to this MCP transport session.',
};

export function fullMcpTools(session?: McpSession, requested?: string): Tool[] {
  const browserTools = registeredTools(session?.binding?.projectId ?? requested);
  const hasConnectedBrowser = connectedProjectIds().length > 0;
  const catalog = session?.offline
    ? offlineExternalToolSchemas()
    : hasConnectedBrowser || session?.binding
      ? browserTools
      : offlineExternalToolSchemas();
  const editorTools = catalog.filter((tool) => MCP_CONTROL_TOOL_NAMES[tool.name] !== true).map((tool): Tool => ({
    name: tool.name,
    description: tool.description,
    annotations: tool.annotations,
    inputSchema: {
      ...tool.input_schema,
      properties: {
        ...tool.input_schema.properties,
        editorProjectId: PROJECT_SELECTOR,
      },
    },
  }));
  return [...MCP_CONTROL_TOOLS, ...editorTools];
}

export function mcpTools(session?: McpSession, requested?: string): Tool[] {
  const tools = fullMcpTools(session, requested);
  return session
    ? projectMcpToolExposure(session.exposure, tools, MCP_CONTROL_TOOL_NAMES)
    : tools;
}

export function ensureMcpToolExposed(session: McpSession, name: string, requested?: string): void {
  const tools = mcpTools(session, requested);
  if (tools.some(tool => tool.name === name)) return;
  const discover = tools.filter(tool => tool.name === 'ToolSearch' || tool.name === 'load_skill');
  if (discover.length && fullMcpTools(session, requested).some(tool => tool.name === name)) {
    throw new ExternalEditorCallError('rejected',
      `Tool "${name}" is not exposed in this MCP session. Call ${discover.map(t => t.name).join(' or ')} first.`, 'TOOL_HIDDEN');
  }
  throw new ExternalEditorCallError('rejected',
    'Tool unavailable for this binding. Check openchatcut_status and refresh the catalog.', 'TOOL_UNAVAILABLE');
}

export function currentToolList(session: McpSession): Tool[] {
  const tools = mcpTools(session);
  session.toolListDigest = mcpToolListDigest(tools);
  // A notification is not proof that a client actually requested the new list.
  session.lastListedDigest = session.toolListDigest;
  return tools;
}

export function editorReadiness(target: string | null) {
  const editor = target ? editorBinding(target) : null;
  const online = !!editor && editorBindingMatches(editor);
  const names = online && target ? new Set(registeredTools(target).map(tool => tool.name)) : null;
  const manualReviewAvailable = !!names && ['begin_edit_session', 'get_edit_session', 'review_edit_session']
    .every(name => names.has(name));
  return { online, manualReviewAvailable, instanceId: mcpInstanceId };
}

export function mcpStatus(session: McpSession, projectId: string | null = null): Record<string, unknown> {
  const catalog = fullMcpTools(session);
  const tools = projectMcpToolExposure(session.exposure, catalog, MCP_CONTROL_TOOL_NAMES);
  const effective = effectiveExposureMode(session.exposure, catalog);
  const binding = session.binding ?? session.offline?.binding() ?? null;
  const target = projectId ?? binding?.projectId ?? null;
  const { online, manualReviewAvailable } = editorReadiness(target);
  const revision = mcpToolListDigest(tools);
  const changed = session.lastListedDigest ? session.lastListedDigest !== revision : null;
  const valid = !binding ? null : session.staleReason ? false
    : session.binding ? editorBindingMatches(session.binding) : online ? false : null;
  const matches = !binding || target === binding.projectId;
  return mcpSessionStatus({
    connectedProjectIds: connectedProjectIds(),
    editors: editorStatuses(),
    binding,
    bindingMode: bindingMode(session),
    toolCount: tools.length,
    exposure: {
      ...mcpToolExposureStatus(session.exposure, tools.length, catalog.length),
      instanceId: mcpInstanceId,
      instanceConflict: !!session.instanceConflict,
      instance: isIsolatedDevProfile() ? 'development' : 'installed',
      targetProjectId: target,
      targetOnline: target ? online : null,
      targetMatchesBinding: matches,
      needsExplicitTarget: !!session.needsExplicitTarget,
      bindingValid: valid,
      manualReviewAvailable: manualReviewAvailable && !session.instanceConflict && !session.needsExplicitTarget
        && !session.targeting && matches && valid !== false && !session.offline && session.builtinApprovalMode !== 'auto',
      requestedToolExposureMode: session.exposure.mode,
      toolExposureMode: effective,
      exposureFallback: effective !== session.exposure.mode ? 'no_discovery_tools' : null,
      catalogRevision: revision,
      catalogChangedSinceList: changed,
      ...(changed ? { catalogAction: 'Refresh tools/list. If still missing, open a new conversation with the target editor online. Check existing drafts before retrying.' } : {}),
    },
  });
}
