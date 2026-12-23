import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ConnectionProbe } from '../../shared/mcp-connection.ts';

// The destination is the listening socket, never a client-supplied URL.
export async function probeMcp(port: number, token: string, projectId?: string): Promise<ConnectionProbe> {
  const url = new URL(`http://127.0.0.1:${port}/api/external-mcp/mcp`);
  const client = new Client({ name: 'agentediting-self-check', version: '1' });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: {
      headers: { 'X-AgentEditing-Self-Check': '1', Authorization: `Bearer ${token}` },
      redirect: 'error',
    },
    fetch: (input, init) => fetch(input, {
      ...init, redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(5000), ...(init?.signal ? [init.signal] : [])]),
    }),
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    if (!tools.some(t => t.name === 'openchatcut_status')) return { ready: false, error: 'session' };
    const result = await client.callTool({ name: 'openchatcut_status', arguments: { projectId } });
    if (result.isError || !result.structuredContent) return { ready: false, error: 'session' };
    const status = result.structuredContent as Record<string, unknown>;
    return {
      instanceId: typeof status.instanceId === 'string' ? status.instanceId : undefined,
      ready: true, toolCount: tools.length, online: status.targetOnline === true,
      manualReviewAvailable: status.manualReviewAvailable === true,
    };
  } catch (error) {
    const code = (error as { code?: number }).code;
    return { ready: false, error: code === 503 ? 'busy' : code === 401 ? 'auth' : code === 404 ? 'session' : 'unreachable' };
  } finally {
    await transport.terminateSession().catch(() => undefined);
    await client.close().catch(() => undefined);
  }
}
