export const EDITOR_CREDENTIALS_CHANNEL = 'openchatcut:editor-credentials';

export interface EditorBootstrapInfo {
  mcpToken: string;
  /** Isolated checkouts must never overwrite global MCP client settings. */
  isolatedDev?: boolean;
}
