import type { IncomingMessage, ServerResponse } from 'node:http';
import { TLSSocket } from 'node:tls';
import type { Plugin } from 'vite';
import {
  editorBinding,
  editorCallBinding,
  touchEditor,
  editorRegistrationMatches,
  nextEditorCall,
  nextEditorCancellation,
  registerEditor,
  settleEditorCall,
  unregisterEditor,
} from '../external-agent/broker.ts';
import { handleMcpRequest, mcpTools } from '../external-agent/mcp.ts';
import { exportJianyingDraft } from '../external-agent/jianying-export.ts';
import { CONNECT_CLIENTS, connectExternalClient } from '../external-agent/client-connect.ts';
import { beginMcpCheck, readMcpCheck } from '../external-agent/mcp-checks.ts';
import { manageCodexRegistration } from '../external-agent/codex-registration.ts';
import { editorReadiness } from '../external-agent/mcp-tool-catalog.ts';
import { probeMcp } from '../external-agent/connection-probe.ts';
import { isIsolatedDevProfile } from '../runtime-profile.ts';
import { claimBrowserProjectOwnership } from '../external-agent/project-edit-ownership.ts';
import {
  EDITOR_BOOTSTRAP_HEADER,
  configuredEditorOrigin,
  editorBootstrapPayload,
  editorCredentialAuthorized,
  externalMcpAuthorized,
  externalMcpToken,
  headerValue,
  trustedEditorRequest,
} from '../editor-auth.ts';
import {
  readBridgeJson,
  routeExternalAgentBridge,
  sendBridgeJson,
  type BridgeOperations,
} from './external-agent-bridge-routes.ts';

export type { BridgeOperations } from './external-agent-bridge-routes.ts';


const bridgeOperations: BridgeOperations = {
  claimBrowserOwnership: claimBrowserProjectOwnership,
  editorRegistrationMatches,
  registerEditor,
  unregisterEditor,
  nextEditorCall,
  nextEditorCancellation,
  settleEditorCall,
  editorCallBinding,
  touchEditor,
  mcpTools,
};







function requestBaseUrl(req: IncomingMessage): string {
  const configured = configuredEditorOrigin();
  if (configured) return configured;
  const protocol = req.socket instanceof TLSSocket ? 'https:' : 'http:';
  return `${protocol}//127.0.0.1:${req.socket.localPort ?? 5199}`;
}

function isJsonRequest(req: IncomingMessage): boolean {
  const contentType = headerValue(req, 'content-type');
  return contentType?.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}

async function handleEditorBootstrap(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!trustedEditorRequest(req, true)) {
    sendBridgeJson(res, 403, { error: 'untrusted editor origin' });
    return;
  }
  if (!isJsonRequest(req) || headerValue(req, EDITOR_BOOTSTRAP_HEADER) !== '1') {
    sendBridgeJson(res, 415, { error: 'editor bootstrap requires JSON and bootstrap header' });
    return;
  }
  if (!editorCredentialAuthorized(req, true)) {
    sendBridgeJson(res, 401, { error: 'invalid editor launch credential' });
    return;
  }
  await readBridgeJson(req);
  sendBridgeJson(res, 200, editorBootstrapPayload());
}

export async function handleExternalAgentBridge(
  req: IncomingMessage,
  res: ServerResponse,
  operations: BridgeOperations = bridgeOperations,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (req.method === 'POST' && url.pathname === '/bootstrap') {
    await handleEditorBootstrap(req, res);
    return;
  }
  const write = req.method === 'POST';
  if (!trustedEditorRequest(req, write)) {
    sendBridgeJson(res, 403, { error: 'untrusted editor origin' });
    return;
  }
  if (!editorCredentialAuthorized(req, write)) {
    sendBridgeJson(res, 401, { error: 'invalid editor bridge credential' });
    return;
  }
  if (write && !isJsonRequest(req)) {
    sendBridgeJson(res, 415, { error: 'editor bridge writes require JSON' });
    return;
  }
  if (write && url.pathname === '/jianying-export') {
    const body = await readBridgeJson(req);
    const result = await exportJianyingDraft(body);
    sendBridgeJson(res, result.ok ? 200 : 400, result);
    return;
  }
  if (write && url.pathname === '/connection') {
    const body = await readBridgeJson(req);
    res.setHeader('Cache-Control', 'no-store');
    const dev = isIsolatedDevProfile();
    const port = req.socket.localPort;
    if (body.action === 'readiness' && typeof body.projectId === 'string') {
      return sendBridgeJson(res, 200, {
        ...editorReadiness(body.projectId), editorId: editorBinding(body.projectId)?.editorInstanceId,
      });
    }
    if (body.action === 'begin') return sendBridgeJson(res, 200, beginMcpCheck());
    if (body.action === 'poll') return sendBridgeJson(res, 200, readMcpCheck(body.handle));
    if (!port || !['inspect', 'probe', 'apply', 'undo'].includes(String(body.action))) {
      return sendBridgeJson(res, 400, { error: 'invalid-request' });
    }
    if (dev && (body.action === 'apply' || body.action === 'undo')) {
      return sendBridgeJson(res, 403, { error: 'isolated-dev' });
    }
    if (body.action === 'probe') {
      if (req.socket.localAddress !== '127.0.0.1' && req.socket.localAddress !== '::ffff:127.0.0.1') {
        return sendBridgeJson(res, 400, { error: 'unsupported-origin' });
      }
      const target = typeof body.projectId === 'string' ? body.projectId : undefined;
      const probe = await probeMcp(port, externalMcpToken(), target);
      return sendBridgeJson(res, 200, {
        ...probe, editorId: target ? editorBinding(target)?.editorInstanceId : undefined,
      });
    }
    try {
      const endpoint = `http://127.0.0.1:${port}/api/external-mcp/mcp`;
      const report = await manageCodexRegistration(endpoint, externalMcpToken(), dev, body);
      return sendBridgeJson(res, 200, report);
    } catch {
      // Never pass child process output or credential data through to the renderer.
      return sendBridgeJson(res, 409, { error: 'inspect-again' });
    }
  }
  if (write && url.pathname === '/connect-client') {
    const body = await readBridgeJson(req);
    const client = body.client;
    if (typeof client !== 'string' || !CONNECT_CLIENTS.includes(client as (typeof CONNECT_CLIENTS)[number])) {
      sendBridgeJson(res, 400, { ok: false, error: 'invalid-client' });
      return;
    }
    // One-click setup edits global client settings and, for Codex, the user
    // environment. A checkout must not replace the installed app's connection.
    if (isIsolatedDevProfile()) {
      sendBridgeJson(res, 403, { ok: false, error: 'isolated-dev' });
      return;
    }
    if (client === 'codex' && process.platform === 'win32') {
      return sendBridgeJson(res, 409, { error: 'preview-required' });
    }
    const result = await connectExternalClient(client, `${requestBaseUrl(req)}/api/external-mcp/mcp`, externalMcpToken());
    sendBridgeJson(res, result.ok ? 200 : 500, result);
    return;
  }
  await routeExternalAgentBridge(req, res, url, operations);
}

export function externalAgentPlugin(): Plugin {
  return {
    name: 'openchatcut-external-agent',
    configureServer(server) {
      server.middlewares.use('/api/external-agent', (req, res) => {
        void handleExternalAgentBridge(req, res).catch((error) => {
          if (!res.headersSent) sendBridgeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        });
      });
      server.middlewares.use('/api/external-mcp/mcp', (req, res) => {
        if (!externalMcpAuthorized(req)) {
          sendBridgeJson(res, 401, { error: 'invalid AgentEditing MCP token' });
          return;
        }
        void handleMcpRequest(req, res, requestBaseUrl(req)).catch((error) => {
          server.config.logger.error(`[external-mcp] ${error instanceof Error ? error.message : String(error)}`);
          if (!res.headersSent) sendBridgeJson(res, 500, { error: 'MCP request failed' });
        });
      });
    },
  };
}
