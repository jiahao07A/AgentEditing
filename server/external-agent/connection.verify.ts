import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { inspectEntry, registrationAction, manageCodexRegistration } from './codex-registration.ts';
import { probeMcp } from './connection-probe.ts';
import { handleMcpRequest, mcpSessionsForTest } from './mcp.ts';
import { handleExternalAgentBridge } from '../plugins/external-agent.ts';
import { blockedHandoffTools, codexLaunchIssue, installedMcpVariable, type CodexReport } from '../../shared/mcp-connection.ts';

const endpoint = 'http://127.0.0.1:5199/api/external-mcp/mcp';
const entry = { name: 'openchatcut', enabled: true, transport: {
  type: 'streamable_http', url: endpoint, bearer_token_env_var: installedMcpVariable,
} };
test('development header helpers are confined to an explicitly selected workspace and verified separately', () => {
  const transport = { type: 'streamable_http', url: endpoint, http_headers_helper: '<redacted>' };
  const local = { name: 'agentediting-dev', enabled: true, transport };
  const result = inspectEntry([local], true, endpoint, true);
  assert.equal(result.state, 'matching');
  assert.equal(result.headerHelper, true);
  assert.equal(result.variable, null);
  assert.equal(inspectEntry([local], true, endpoint).state, 'different');
  assert.equal(inspectEntry([local], true, endpoint + '/wrong', true).state, 'different');
  assert.equal(inspectEntry([{ ...local, enabled: false }], true, endpoint, true).state, 'disabled');
  assert.equal(inspectEntry([{ ...local, name: 'openchatcut' }], false, endpoint, true).state, 'different');
  for (const extra of [{ bearer_token_env_var: installedMcpVariable }, { http_headers_helper: '' },
    { http_headers: { Authorization: '<redacted>' } }, { env_http_headers: { authorization: 'OTHER' } }]) {
    assert.equal(inspectEntry([{ ...local, transport: { ...transport, ...extra } }], true, endpoint, true).state, 'different');
  }
  const report: CodexReport = {
    cli: true, version: '0.179.0', customHome: false, configHome: 'fixture',
    global: 'missing', workspace: result.state, workspaceHeaderHelper: result.headerHelper,
    variable: null, globalVariable: null, blockedTools: [], userCredential: 'unknown',
    processCredential: 'unknown', action: 'none', canUndo: false, revision: 'test',
  };
  assert.ok(codexLaunchIssue(report, 'trusted', 'inspect', false));
  assert.equal(codexLaunchIssue(report, 'trusted', 'inspect', true), null);
});

test('registration protects existing entries and isolates development', async () => {
  assert.equal(inspectEntry([entry], false, endpoint).state, 'matching');
  assert.equal(inspectEntry([entry], true, endpoint).state, 'missing');
  assert.equal(inspectEntry([{ ...entry, enabled: false }], false, endpoint).state, 'disabled');
  assert.equal(inspectEntry([entry], false, endpoint + '/other').state, 'different');
  assert.throws(() => inspectEntry({}, false, endpoint));
  assert.deepEqual(inspectEntry([{ ...entry, disabled_tools: ['target_project'] }], false, endpoint).blockedTools, ['target_project']);
  assert(inspectEntry([{ ...entry, enabled_tools: ['list_projects'] }], false, endpoint).blockedTools?.includes('openchatcut_status'));
  assert.equal(inspectEntry([{ ...entry, enabled_tools: [] }], false, endpoint).state, 'matching');
  const disabled = ['load_skill', 'read_timeline', 'edit_item'];
  const { blockedTools } = inspectEntry([{ ...entry, disabled_tools: disabled }], false, endpoint);
  const report = { cli: true, global: 'matching', blockedTools } as CodexReport;
  assert.deepEqual(new Set(blockedHandoffTools(report, 'broll')), new Set(disabled));
  assert.deepEqual(blockedHandoffTools(report, 'inspect'), ['read_timeline']);
  assert.equal(codexLaunchIssue(report, undefined, 'check', false), null);
  assert.match(codexLaunchIssue(report, undefined, 'broll', true) ?? '', /权限/);
  assert.equal(codexLaunchIssue(report, undefined, 'custom', true), null);
  const missing = { ...report, global: 'missing' as const, blockedTools: [] };
  assert.equal(codexLaunchIssue(missing, undefined, 'check', false), null);
  assert.ok(codexLaunchIssue(missing, undefined, 'broll', true), 'a check cannot authorize a missing project connection');
  for (const global of ['disabled', 'different'] as const) {
    assert.ok(codexLaunchIssue({ ...missing, global }, undefined, 'check', false));
  }
  assert.ok(codexLaunchIssue({ ...missing, blockedTools: ['openchatcut_status'] }, undefined, 'check', false));
  assert.ok(codexLaunchIssue({ ...missing, userCredential: 'different' }, undefined, 'check', false));
  for (const url of [endpoint.replace('127.0.0.1', 'localhost'), endpoint + '?toolExposure=progressive']) {
    assert.equal(inspectEntry([{ ...entry, transport: { ...entry.transport, url } }], false, endpoint).state, 'matching');
  }
  for (const url of [endpoint.replace('5199', '5200'), endpoint.replace('127.0.0.1', 'not-localhost.invalid'), endpoint + '?redirect=other', 'invalid']) {
    assert.equal(inspectEntry([{ ...entry, transport: { ...entry.transport, url } }], false, endpoint).state, 'different');
  }
  assert.equal(registrationAction(false, 'missing', null, 'missing', 'missing'), 'register');
  assert.equal(registrationAction(false, 'missing', null, 'missing', 'matching'), 'none');
  assert.equal(registrationAction(false, 'matching', installedMcpVariable, 'missing', 'unknown'), 'credential');
  assert.equal(registrationAction(false, 'matching', installedMcpVariable, 'matching', 'matching'), 'none');
  for (const state of ['different', 'unknown', 'disabled'] as const) {
    assert.equal(registrationAction(false, state, null, 'missing', 'unknown'), 'none');
  }
  assert.equal(registrationAction(true, 'missing', null, 'missing', 'unknown'), 'none');
  assert.equal(registrationAction(false, 'missing', null, 'different', 'unknown'), 'none');
  await assert.rejects(manageCodexRegistration(endpoint, 'fake', true, { action: 'apply' }), /read only/);
});

test('self-test uses local HTTP, terminates the transport, and cannot verify a user check', async () => {
  const token = randomUUID();
  const saved = process.env.OPENCHATCUT_MCP_TOKEN;
  process.env.OPENCHATCUT_MCP_TOKEN = token;
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/api/external-mcp/')) {
      if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); res.end(); return; }
      void handleMcpRequest(req, res, endpoint);
    } else void handleExternalAgentBridge(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert(address && typeof address !== 'string');
    const base = 'http://127.0.0.1:' + address.port;
    const request = (body: object, origin = base) => fetch(base + '/connection', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal((await request({ action: 'begin' }, 'https://example.org')).status, 403);
    const check = await (await request({ action: 'begin' })).json();
    assert(check.handle && check.checkId);
    const report = await (await request({ action: 'probe' })).json();
    assert.equal(report.ready, true);
    assert(report.toolCount > 0);
    assert.equal(mcpSessionsForTest().length, 0);
    assert.equal((await (await request({ action: 'poll', handle: check.handle })).json()).state, 'waiting');
    assert.deepEqual(await probeMcp(address.port, 'invalid'), { ready: false, error: 'auth' });
  } finally {
    if (saved === undefined) delete process.env.OPENCHATCUT_MCP_TOKEN;
    else process.env.OPENCHATCUT_MCP_TOKEN = saved;
    server.closeAllConnections();
    server.close();
  }
});
