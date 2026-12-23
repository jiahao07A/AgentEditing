export interface McpSessionStatusInput {
  connectedProjectIds: string[];
  editors: unknown[];
  binding: unknown;
  bindingMode: 'browser' | 'offline' | null;
  toolCount: number;
  exposure: Record<string, unknown>;
}

export function mcpSessionStatus(input: McpSessionStatusInput): Record<string, unknown> {
  const serverDirect = input.bindingMode === 'offline'
    || (!input.bindingMode && !input.connectedProjectIds.length);
  return {
    connectedProjectIds: input.connectedProjectIds,
    editors: input.editors,
    sessionBinding: input.binding,
    bindingMode: input.bindingMode,
    availableToolTier: serverDirect ? 'server-direct' : 'browser',
    offlineFallback: 'Only with explicit unattended approval. For manual review open the target and use requireBrowser=true.',
    browserRequiredFor: [
      'visual/canvas inspection',
      'generation',
      'upload',
      'network',
      'preset',
      'browser render and export tools (offline export_video is separate)',
      'manual approval',
    ],
    toolCount: input.toolCount,
    ...input.exposure,
  };
}
