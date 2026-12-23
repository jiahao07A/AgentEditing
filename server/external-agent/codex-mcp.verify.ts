// Optional, local Codex CLI integration. No credentials, login or model turn.
// Only an isolated test server is registered. Its private fixture key is synthetic.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { inspectCodexInstallation } from '../codex/installation.ts';

const installed = await inspectCodexInstallation();
if (!installed.path && process.argv.includes('--if-available')) {
  console.log('SKIP Codex callback integration requires the Codex CLI');
  process.exit(0);
}
assert(installed.path, 'Local Codex CLI required');
const root = await mkdtemp(join(tmpdir(), 'ae-mcp-cli-'));
process.env.USERPROFILE = process.env.HOME = root;
process.env.OPENCHATCUT_DEV_PROFILE_ID = randomUUID();
delete process.env.OPENCHATCUT_DATA_DIR;
assert.equal(homedir(), root);
const { defaultRootDir } = await import('../runtime-profile.ts');
const home = join(defaultRootDir(), 'codex');
assert(home.startsWith(root + sep));
await mkdir(home, { recursive: true });
const { CodexAppServerClient } = await import('../codex/app-server.ts');
const { handleMcpRequest, resetMcpSessionsForTest } = await import('./mcp.ts');
const { beginMcpCheck, readMcpCheck } = await import('./mcp-checks.ts');
const { registerEditor, resetExternalAgentBrokerForTest } = await import('./broker.ts');
const key = randomUUID();
const server = createServer((req, res) => {
  if (req.headers['x-fixture'] !== key) { res.writeHead(403); res.end(); return; }
  void handleMcpRequest(req, res, 'http://127.0.0.1:' + req.socket.localPort);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
assert(address && typeof address === 'object');
const name = 'agentediting-dev';
const client = new CodexAppServerClient(installed.path);
try {
  await writeFile(join(home, 'config.toml'), `[mcp_servers.agentediting-dev]
url = "http://127.0.0.1:${address.port}/api/external-mcp/mcp"
http_headers = { "X-Fixture" = "${key}" }
`);
  const thread = await client.request('thread/start', { cwd: root, ephemeral: true }) as { thread: { id: string } };
  const threadId = thread.thread.id;
  const inventory = async (id = threadId) => {
    const result = await client.request('mcpServerStatus/list', { serverName: name, threadId: id }) as {
      data: { name: string; tools: Record<string, unknown> }[];
    };
    return result.data.find(server => server.name === name)?.tools ?? {};
  };
  const before = await inventory();
  console.log('Codex', installed.version, 'initial tools', Object.keys(before).length);
  assert(before.openchatcut_status);
  const challenge = beginMcpCheck();
  const response = await client.request('mcpServer/tool/call', {
    threadId, server: name, tool: 'openchatcut_status', arguments: { checkId: challenge.checkId },
  }) as { isError?: boolean };
  assert(!response.isError);
  const proof = readMcpCheck(challenge.handle);
  assert(proof.state === 'verified' && proof.codex, 'Codex callback should be identified for the launch UI');
  console.log('Real CLI callback accepted');
  await registerEditor('demo', 'test-editor', 'test-revision', [
    { name: 'fixture_read', input_schema: { type: 'object', properties: {} } },
  ]);
  await new Promise(resolve => setTimeout(resolve, 1200));
  const after = await inventory();
  console.log('Same-thread inventory after registration:', Object.keys(after).length, 'new tool visible:', !!after.fixture_read);
  const check = await client.request('mcpServer/tool/call', {
    threadId, server: name, tool: 'openchatcut_status', arguments: { projectId: 'demo' },
  }) as { structuredContent?: { toolCount: number; targetOnline: boolean; catalogChangedSinceList: boolean } };
  console.log('Server reports', check.structuredContent?.toolCount, 'target online', check.structuredContent?.targetOnline);
  console.log('Catalog drift reported:', check.structuredContent?.catalogChangedSinceList);
  if (!after.fixture_read) assert.equal(check.structuredContent?.catalogChangedSinceList, true);
  await new Promise(resolve => setTimeout(resolve, 4000));
  const later = await inventory();
  console.log('After 5s:', Object.keys(later).length, 'new tool visible:', !!later.fixture_read);
  const next = await client.request('thread/start', { cwd: root, ephemeral: true }) as { thread: { id: string } };
  const fresh = await inventory(next.thread.id);
  console.log('New thread:', Object.keys(fresh).length, 'new tool visible:', !!fresh.fixture_read);
  await client.request('config/mcpServer/reload', {});
  await new Promise(resolve => setTimeout(resolve, 1000));
  const reloaded = await inventory();
  console.log('After reload:', Object.keys(reloaded).length, 'new tool visible:', !!reloaded.fixture_read);
  assert(fresh.fixture_read || reloaded.fixture_read, 'No tested recovery refreshed the catalog');
} finally {
  client.stop();
  await resetMcpSessionsForTest();
  resetExternalAgentBrokerForTest();
  server.closeAllConnections();
  server.close();
}
