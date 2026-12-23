import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateVerifyHome } from '../../shared/verify-home.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { CURRENT_PROJECT_VERSION } from '../../shared/project-version.ts';
import type { ProjectDoc } from '../../src/editor/types.ts';

function projectDoc(width = 1920, height = 1080, fit?: 'cover' | 'contain'): ProjectDoc {
  return {
    version: CURRENT_PROJECT_VERSION,
    assets: [],
    mediaFolders: [],
    activeTimelineId: 'timeline-1',
    timelines: [{
      id: 'timeline-1',
      name: 'Timeline 1',
      order: 0,
      fps: 30,
      width,
      height,
      items: [],
      selectedId: null,
      trackOrder: ['track-v1'],
      tracks: { 'track-v1': { kind: 'video' } },
      ...(fit ? { fit } : {}),
    }],
  };
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  return address.port;
}

type CallToolResult = Awaited<ReturnType<Client['callTool']>>;

function resultField(result: CallToolResult, key: string): unknown {
  const content = toolFields(result);
  assert(key in content);
  return content[key];
}

function sessionId(result: CallToolResult): string {
  const value = resultField(result, 'editSessionId');
  assert(typeof value === 'string');
  return value;
}

const root = await mkdtemp(join(tmpdir(), 'occ-offline-mcp-'));
const restoreHome = isolateVerifyHome(root);

// The store captures the profile home at module evaluation; delay these known
// modules so this verification can never touch the user's real project data.
const { getStoredEntry, setStoredEntry } = await import('../plugins/project-store.ts');
const { resetSqliteStoreForTests } = await import('../storage/sqlite-store.ts');
const { resetSearchForTests } = await import('../storage/fulltext-search.ts');
const {
  registerEditor,
  resetExternalAgentBrokerForTest,
  unregisterEditor,
} = await import('./broker.ts');
const {
  handleMcpRequest,
  mcpSessionsForTest,
  resetMcpSessionsForTest,
} = await import('./mcp.ts');
const { toolFields } = await import('./mcp-session-verifier.ts');

const projectId = 'offline-mcp-project';
await setStoredEntry(`project:${projectId}`, projectDoc());
await setStoredEntry('projects', [{ id: projectId, name: 'Offline MCP', updatedAt: 1 }]);
await resetMcpSessionsForTest();
resetExternalAgentBrokerForTest();

let serverBase = 'http://127.0.0.1';
const server = createServer((req, res) => {
  void handleMcpRequest(req, res, serverBase).catch((error) => {
    if (!res.headersSent) res.writeHead(500);
    res.end(error instanceof Error ? error.message : String(error));
  });
});
const port = await listen(server);
const mcpUrl = new URL(`http://127.0.0.1:${port}/mcp`);
const clients: Client[] = [];

async function connect(name: string): Promise<Client> {
  const client = new Client({ name, version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(mcpUrl));
  clients.push(client);
  return client;
}

try {
  const client = await connect('offline-flow');
  let catalogChanges = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { catalogChanges++; });
  const initialTools = new Set((await client.listTools()).tools.map((tool) => tool.name));
  assert.equal(initialTools.has('target_project'), true);
  assert.equal(initialTools.has('set_aspect_ratio'), true);
  assert.equal(initialTools.has('submit_render_job'), false);

  const protectedTarget = await client.callTool({ name: 'target_project', arguments: { projectId, requireBrowser: true } });
  assert.equal(resultField(protectedTarget, 'code'), 'EDITOR_REQUIRED');
  assert.equal(mcpSessionsForTest()[0].bindingMode, null);
  const target = await client.callTool({ name: 'target_project', arguments: { projectId } });
  assert.notEqual(target.isError, true);
  assert.equal(resultField(target, 'bindingMode'), 'offline');
  assert.equal(mcpSessionsForTest()[0].bindingMode, 'offline');
  const afterTarget = new Set((await client.listTools()).tools.map((tool) => tool.name));
  assert.deepEqual(afterTarget, initialTools, 'binding an offline project retains the available tools');
  assert.equal(catalogChanges, 0, 'an unchanged tool list must not trigger a client refresh');

  const mustStayOffline = await client.callTool({ name: 'target_project', arguments: { projectId, requireBrowser: true } });
  assert.equal(resultField(mustStayOffline, 'code'), 'OFFLINE_BOUND');
  assert.equal(mcpSessionsForTest()[0].bindingMode, 'offline');
  const manual = await client.callTool({ name: 'begin_edit_session', arguments: { approvalMode: 'manual' } });
  assert.equal(manual.isError, true);
  assert.equal(resultField(manual, 'outcome'), 'rejected');
  assert.equal(resultField(manual, 'code'), 'TARGET_REQUIRED');
  const reaffirm = await client.callTool({ name: 'target_project', arguments: { projectId } });
  assert.equal(resultField(reaffirm, 'bindingMode'), 'offline');

  const begin = await client.callTool({ name: 'begin_edit_session', arguments: { approvalMode: 'auto' } });
  const editSessionId = sessionId(begin);
  const wrongMode = await client.callTool({ name: 'begin_edit_session', arguments: { approvalMode: 'manual', reuseExisting: true } });
  assert.equal(resultField(wrongMode, 'code'), 'APPROVAL_MODE_MISMATCH');
  const other = await client.callTool({ name: 'target_project', arguments: { projectId: 'another-project', requireBrowser: true } });
  assert.equal(resultField(other, 'code'), 'PROJECT_MISMATCH');
  const blockedReview = await client.callTool({ name: 'review_edit_session', arguments: { editSessionId } });
  assert.equal(resultField(blockedReview, 'code'), 'TARGET_REQUIRED');
  const previous = await client.callTool({ name: 'get_edit_session', arguments: { editSessionId, editorProjectId: projectId } });
  assert.equal(resultField(previous, 'status'), 'drafting');
  await client.callTool({ name: 'target_project', arguments: { projectId } });
  const { OfflineExternalEditRuntime } = await import('./offline-runtime.ts');
  const { mcpInstanceId } = await import('./mcp-checks.ts');
  const prototype = OfflineExternalEditRuntime.prototype;
  const validate = prototype.validateAvailability;
  for (const { code, recovering } of [
    { code: 'BINDING_BUSY' }, { code: 'INVALID_ARGUMENT' },
    { code: 'INSTANCE_MISMATCH' }, { code: 'INSTANCE_MISMATCH', recovering: true },
  ]) {
    if (recovering) {
      const wrong = await client.callTool({ name: 'target_project', arguments: { projectId, expectedInstanceId: 'other' } });
      assert.equal(resultField(wrong, 'code'), 'INSTANCE_MISMATCH');
    }
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    prototype.validateAvailability = async function () {
      started.resolve();
      await resume.promise;
      await validate.call(this);
    };
    const pending = client.callTool({ name: 'target_project', arguments: recovering
      ? { projectId, expectedInstanceId: mcpInstanceId, requireBrowser: false } : { projectId } });
    try {
      await Promise.race([started.promise, pending.then(() => { throw Error('Expected a pending offline renewal'); })]);
      const later = code === 'INSTANCE_MISMATCH' && !recovering ? { expectedInstanceId: 'another-instance' }
        : code === 'INVALID_ARGUMENT' ? { requireBrowser: 'yes' } : { requireBrowser: true };
      const conflict = await client.callTool({ name: 'target_project', arguments: { projectId: 'B', ...later } });
      assert.equal(resultField(conflict, 'code'), code);
    } finally {
      prototype.validateAvailability = validate;
      resume.resolve();
      await pending;
    }
    const refused = await client.callTool({ name: 'review_edit_session', arguments: { editSessionId } });
    assert.equal(resultField(refused, 'code'), code === 'INSTANCE_MISMATCH' ? code : 'TARGET_REQUIRED');
    if (code === 'INSTANCE_MISMATCH') {
      const implicit = await client.callTool({ name: 'target_project', arguments: { projectId } });
      assert.equal(resultField(implicit, 'code'), code);
      const strict = await client.callTool({ name: 'target_project', arguments: { projectId, expectedInstanceId: mcpInstanceId } });
      assert.equal(resultField(strict, 'code'), 'OFFLINE_BOUND');
    }
    const recovered = await client.callTool({ name: 'target_project', arguments: {
      projectId, expectedInstanceId: mcpInstanceId, requireBrowser: false,
    } });
    assert.equal(resultField(recovered, 'bindingMode'), 'offline');
    const draft = await client.callTool({ name: 'get_edit_session', arguments: { editSessionId, editorProjectId: projectId } });
    assert.equal(resultField(draft, 'status'), 'drafting');
  }
  const edit = await client.callTool({
    name: 'set_aspect_ratio',
    arguments: { editSessionId, ratio: '9:16', fit: 'contain' },
  });
  assert.notEqual(edit.isError, true);
  // Catalog-driven tools must work over the real MCP transport too: the offline
  // session's context carries the bundled template registry.
  const templates = await client.callTool({ name: 'list_templates', arguments: { editSessionId } });
  assert.notEqual(templates.isError, true);
  const total = resultField(templates, 'total');
  assert(typeof total === 'number');
  assert.ok(total > 100, `expected the bundled template catalog, got ${String(total)}`);
  const review = await client.callTool({
    name: 'review_edit_session',
    arguments: { editSessionId, summary: 'Vertical edit' },
  });
  assert.equal(resultField(review, 'status'), 'applied');
  assert.deepEqual((await getStoredEntry(`project:${projectId}`)).value, projectDoc(1080, 1920, 'contain'));
  const versions = (await getStoredEntry(`versions:${projectId}`)).value;
  assert(Array.isArray(versions) && versions.length === 1);
  assert(versions[0] && typeof versions[0] === 'object' && 'doc' in versions[0]);
  assert.deepEqual(versions[0].doc, projectDoc());

  const staleClient = await connect('offline-stale');
  await staleClient.callTool({ name: 'target_project', arguments: { projectId } });
  const staleId = sessionId(await staleClient.callTool({
    name: 'begin_edit_session',
    arguments: { approvalMode: 'auto' },
  }));
  await staleClient.callTool({
    name: 'set_aspect_ratio',
    arguments: { editSessionId: staleId, ratio: '16:9' },
  });
  const concurrent = projectDoc(1280, 720);
  await setStoredEntry(`project:${projectId}`, concurrent);
  const staleReview = await staleClient.callTool({
    name: 'review_edit_session',
    arguments: { editSessionId: staleId },
  });
  assert.equal(staleReview.isError, true);
  assert.equal(resultField(staleReview, 'outcome'), 'stale');
  assert.deepEqual((await getStoredEntry(`project:${projectId}`)).value, concurrent);

  const takeoverClient = await connect('offline-takeover');
  await takeoverClient.callTool({ name: 'target_project', arguments: { projectId } });
  const takeoverId = sessionId(await takeoverClient.callTool({
    name: 'begin_edit_session',
    arguments: { approvalMode: 'auto' },
  }));
  await takeoverClient.callTool({
    name: 'set_aspect_ratio',
    arguments: { editSessionId: takeoverId, ratio: '9:16' },
  });
  registerEditor(projectId, 'browser-owner', 'browser-revision', []);
  const takeoverReview = await takeoverClient.callTool({
    name: 'review_edit_session',
    arguments: { editSessionId: takeoverId },
  });
  assert.equal(takeoverReview.isError, true);
  assert.equal(resultField(takeoverReview, 'outcome'), 'stale');
  assert.deepEqual((await getStoredEntry(`project:${projectId}`)).value, concurrent);
  await unregisterEditor(projectId, 'browser-owner');
  const previousOrigin = process.env.OPENCHATCUT_EDITOR_URL;
  try {
    const origin = 'https://editor.example';
    process.env.OPENCHATCUT_EDITOR_URL = origin + '/?discard=private';
    const before = (await getStoredEntry('projects')).value;
    serverBase = 'https://unconfigured.invalid';
    const invalid = await connect('invalid-origin');
    const refused = await invalid.callTool({ name: 'create_project', arguments: {} });
    assert.equal(resultField(refused, 'code'), 'INVALID_ARGUMENT');
    assert.deepEqual((await getStoredEntry('projects')).value, before, 'invalid origin must fail before creating a project');
    serverBase = origin;
    const configured = await connect('configured-origin');
    const created = await configured.callTool({ name: 'create_project', arguments: {
      name: 'Configured editor', editorBaseUrl: 'https://client.invalid',
    } });
    const id = resultField(created, 'id');
    const url = origin + '/#/editor/' + id;
    assert.equal(resultField(created, 'editorUrl'), url);
    const listed = await configured.callTool({ name: 'list_projects', arguments: { projectId: id, limit: 1 } });
    assert.deepEqual(resultField(listed, 'items'), [created.structuredContent]);
    const link = await configured.callTool({ name: 'get_editor_url', arguments: { projectId: id } });
    assert.equal(resultField(link, 'editorUrl'), url);
    const target = await configured.callTool({ name: 'target_project', arguments: { projectId: id, requireBrowser: true } });
    assert.equal(resultField(target, 'editorUrl'), url);
  } finally {
    if (previousOrigin === undefined) delete process.env.OPENCHATCUT_EDITOR_URL;
    else process.env.OPENCHATCUT_EDITOR_URL = previousOrigin;
  }
} finally {
  await resetMcpSessionsForTest();
  await Promise.all(clients.map((client) => client.close().catch(() => undefined)));
  resetExternalAgentBrokerForTest();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await getStoredEntry('projects');
  // The store and its search index each keep the SQLite fixture files open;
  // Windows cannot remove the directory until both close.
  resetSqliteStoreForTests();
  resetSearchForTests();
  restoreHome();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
}

console.log('offline-mcp.verify: ok');
