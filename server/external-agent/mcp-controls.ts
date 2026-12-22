import type { Tool } from '@modelcontextprotocol/sdk/types.js';

const expectedInstanceId = { type: 'string', description: 'Pass the exact public instanceId from the original handoff, never a token.' };
const editorBaseUrl = { type: 'string', description: 'Deprecated and ignored. Editor links use the server-configured origin.' };

export const MCP_CONTROL_TOOLS: Tool[] = [
  {
    name: 'openchatcut_status',
    description: 'Show connected AgentEditing editors, this transport session binding, and capability status.',
    inputSchema: { type: 'object', properties: {
      projectId: { type: 'string', description: 'Check the selected project without binding or acquiring a lease.' },
      expectedInstanceId,
      checkId: { type: 'string', description: 'Optional one-time identifier from the editor connection check. Never send credentials.' },
    } },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_projects',
    description: 'List projects, newest first. Use projectId for a handoff. With limit or cursor returns {items,nextCursor,total}; use compact for large libraries.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', minLength: 1 },
        expectedInstanceId,
        compact: { type: 'boolean' },
        cursor: { type: 'string', description: 'Opaque nextCursor from the prior page. If PROJECT_LIST_CHANGED, restart without cursor.' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        includeDeleted: { type: 'boolean' },
        editorBaseUrl,
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'create_project',
    description: 'Create an empty AgentEditing project with one active timeline and one video track.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
        compositionWidth: { type: 'number' },
        compositionHeight: { type: 'number' },
        fps: { type: 'number' },
        editorBaseUrl,
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'target_project',
    description: 'Permanently bind this MCP transport to a live browser editor, or to an existing stored project through the offline fallback.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' }, editorBaseUrl,
        expectedInstanceId,
        requireBrowser: { type: 'boolean', description: 'Set true for manual review. Refuse offline fallback without claiming the project.' },
      },
      required: ['projectId'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_editor_url',
    description: 'Return the AgentEditing editor URL for this session project or an explicitly named project.',
    inputSchema: {
      type: 'object',
      properties: { projectId: { type: 'string' }, editorBaseUrl },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

export const MCP_CONTROL_TOOL_NAMES: Record<string, true> = Object.fromEntries(
  MCP_CONTROL_TOOLS.map((tool) => [tool.name, true]),
);
