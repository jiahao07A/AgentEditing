import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { CodexTurnStreamEvent } from '../../shared/codex-agent.ts';
import { codexCommand } from './command.ts';

// Resolve the server only after assigning a disposable user home. A fake
// process must never load or seed an installed client's session files.
const directory = await mkdtemp(join(tmpdir(), 'openchatcut-codex-verify-'));
const profileId = 'db74d7b0-1664-46c8-82fc-471c9aef9f46';
process.env.HOME = process.env.USERPROFILE = directory;
process.env.OPENCHATCUT_DEV_PROFILE_ID = profileId;
const { CODEX_DISABLED_FEATURES, CodexAppServerClient } = await import('./app-server.ts');
const { CodexTurnManager } = await import('./turn-manager.ts');
const { mapCodexModels, parseCodexTurnRequest, readCodexAccount } = await import('../plugins/codex-agent.ts');
const { KEY_NAMES, seedKeystore } = await import('../keystore.ts');

seedKeystore({
  ...Object.fromEntries(KEY_NAMES.map((name) => [name, ''])),
  CODEX_REASONING_EFFORT: 'high',
});
const turnBody = {
  requestId: 'reasoning-precedence',
  system: 'System',
  prompt: 'Prompt',
  projectId: 'project-1',
  tools: [],
};
assert.equal(parseCodexTurnRequest(turnBody).reasoningEffort, 'high',
  'legacy callers without an effort still use the saved setting');
assert.equal(parseCodexTurnRequest({ ...turnBody, reasoningEffort: null }).reasoningEffort, undefined,
  'an explicit model capability decision suppresses the saved effort');

const windowsShim = codexCommand(
  'C:\\Program Files\\Open&AI\\codex.cmd',
  ['--version', 'model=name&danger'],
  'win32',
);
assert.match(windowsShim.executable, /cmd\.exe$/i);
assert.equal(windowsShim.windowsVerbatimArguments, true);
assert.deepEqual(windowsShim.args.slice(0, 3), ['/d', '/s', '/c']);
assert.equal(windowsShim.args.length, 4, 'cmd.exe receives one escaped command after /c');
assert.match(windowsShim.args[3], /^"C:\\Program\^ Files\\Open\^&AI\\codex\.cmd /);
assert.match(windowsShim.args[3], /\^"model=name\^&danger\^""$/);

const FAKE_APP_SERVER = String.raw`
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const email = JSON.parse(readFileSync(join(process.env.CODEX_HOME, 'auth.json'), 'utf8')).tokens.account_id;


if (process.env.CODEX_HOME !== ${JSON.stringify(join(directory, '.agentediting', 'dev-profiles', profileId, 'codex'))}) {
  throw new Error('Codex used the wrong session directory');
}
const requiredFeatureArgs = ${JSON.stringify(CODEX_DISABLED_FEATURES.map((feature) => `features.${feature}=false`))};
if (requiredFeatureArgs.some((arg) => !process.argv.includes(arg))) process.exit(71);
if (!process.argv.includes('features.code_mode_host=true')) process.exit(71);
if (!process.argv.includes('features.view_image=false') || process.argv.includes('tools.view_image=false')
  || !process.argv.includes('web_search=disabled')) process.exit(71);
if (process.argv.includes('debug')) {
  if (process.argv.at(-1) !== 'models') process.exit(82);
  console.log(JSON.stringify({ models: [{ slug: 'gpt-5.4', supports_search_tool: true }] }));
  process.exit(0);
}
const native = process.argv.includes('--native');
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
let activeThread = '';
let activeTurn = '';

function toolRequest() {
  send({
    id: 'dynamic-1',
    method: 'item/tool/call',
    params: {
      threadId: activeThread,
      turnId: activeTurn,
      callId: 'call-1',
      tool: native ? 'view_timeline_frames' : 'read_project',
      ...(native ? { namespace: 'openchatcut' } : {}),
      arguments: { section: 'timeline' },
    },
  });
}

function connectorRequest() {
  send({
    id: 'connector-1',
    method: 'item/tool/call',
    params: {
      threadId: activeThread,
      turnId: activeTurn,
      callId: 'connector-call-1',
      tool: native ? 'view_timeline_frames' : 'google_drive_search',
      namespace: 'unexpected',
      arguments: { query: 'private files' },
    },
  });
}

let notifyOnRead = false;
lines.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    if (process.env.OPENAI_API_KEY || process.env.CODEX_ACCESS_TOKEN) process.exit(72);
    send({ id: message.id, result: { serverInfo: { name: 'fake-codex' } } });
    return;
  }
  if (message.method === 'initialized') return;
  if (message.method === 'test/switchDuringRead') {
    notifyOnRead = true;
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === 'account/rateLimits/read') return; // Hold the old session's quota request.
  if (message.method === 'account/read') {
    if (notifyOnRead) {
      notifyOnRead = false;
      const stale = { type: 'chatgpt', email: 'stale@example.com', planType: 'pro' };
      process.stdout.write(JSON.stringify({ id: message.id, result: { account: stale } }) + '\n'
        + JSON.stringify({ method: 'account/updated', params: {} }) + '\n');
      return;
    }
    const reply = () => send({ id: message.id, result: { account: { type: 'chatgpt', email, planType: 'pro' } } });
    if (email === 'second@example.com') setTimeout(reply, 8500);
    else reply();
    return;
  }
  if (message.method === 'account/login/start') {
    const device = message.params.type === 'chatgptDeviceCode';
    const loginId = device ? 'login-2' : 'login-1';
    send({
      id: message.id,
      result: device
        ? { type: message.params.type, loginId, verificationUrl: 'https://auth.openai.com/device', userCode: 'ABCD-1234' }
        : { type: message.params.type, loginId, authUrl: 'https://auth.openai.com/test' },
    });
    if (!device) send({ method: 'account/login/completed', params: { loginId, success: true } });
    return;
  }
  if (message.method === 'account/login/cancel') {
    if (message.params.loginId !== 'login-2') process.exit(76);
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === 'test/hang') return;
  if (message.method === 'modelProvider/list') {
    send({ id: message.id, result: { defaultProviderId: process.argv.includes('--custom') ? 'custom' : 'openai' } });
    return;
  }
  if (message.method === 'thread/start') {
    const tools = message.params.dynamicTools;
    const deferred = tools.find(t => t.name === 'openchatcut');
    if (native) {
      if (!message.params.config.features.code_mode_tool_search || tools.some(t => t.name === 'ToolSearch')) process.exit(83);
      if (deferred?.type !== 'namespace' || deferred.tools.length !== 1
        || deferred.tools[0].name !== 'view_timeline_frames' || !deferred.tools[0].deferLoading) process.exit(84);
    } else if (deferred || tools.some(t => t.deferLoading) || !tools.some(t => t.name === 'ToolSearch')) process.exit(85);
    if (message.params.model !== 'gpt-5.4') process.exit(77);
    if (!message.params.dynamicTools?.some((tool) => tool.name === 'read_project')) process.exit(79);
    if (!message.params.baseInstructions?.includes('without changing the project')) process.exit(80);
    if (message.params.config?.features?.code_mode !== false
      || message.params.config?.features?.code_mode_host !== true
      || message.params.config?.features?.computer_use !== false
      || message.params.config?.features?.view_image !== false
      || message.params.config?.tools?.view_image !== undefined
      || message.params.config?.features?.unified_exec !== false
      || message.params.config?.web_search !== 'disabled') process.exit(81);
    activeThread = 'thread-1';
    send({ id: message.id, result: { thread: { id: activeThread } } });
    return;
  }
  if (message.method === 'turn/start') {
    if (message.params.effort !== 'high') process.exit(78);
    activeTurn = 'turn-1';
    send({ id: message.id, result: { turn: { id: activeTurn } } });
    send({
      id: 'approval-1',
      method: 'item/commandExecution/requestApproval',
      params: { threadId: activeThread, turnId: activeTurn },
    });
    return;
  }
  if (message.id === 'approval-1') {
    if (message.result?.decision !== 'decline') process.exit(73);
    connectorRequest();
    return;
  }
  if (message.id === 'connector-1') {
    if (message.result?.success !== false) process.exit(75);
    toolRequest();
    return;
  }
  if (message.id === 'dynamic-1') {
    if (message.result?.success === false) return; // late call was rejected
    if (message.result?.success !== true) process.exit(74);
    send({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: activeThread,
        turnId: activeTurn,
        tokenUsage: {
          total: {
            inputTokens: 321,
            cachedInputTokens: 200,
            outputTokens: 89,
            reasoningOutputTokens: 34,
            totalTokens: 410,
          },
          modelContextWindow: 272000,
        },
      },
    });
    send({
      method: 'item/agentMessage/delta',
      params: { threadId: activeThread, turnId: activeTurn, delta: 'Tool confirmed.' },
    });
    send({
      method: 'turn/completed',
      params: { threadId: activeThread, turn: { id: activeTurn, status: 'completed' } },
    });
    // Simulate notifications already on the wire while the terminal thread
    // is still registered for cleanup. Neither may reach the editor.
    send({ method: 'item/agentMessage/delta', params: {
      threadId: activeThread, turnId: activeTurn, delta: 'stale response',
    } });
    toolRequest();
    return;
  }
  if (message.method === 'thread/delete' || message.method === 'turn/interrupt') {
    send({ id: message.id, result: {} });
    return;
  }
  send({ id: message.id, error: { code: -32601, message: 'unsupported' } });
});
`;

const scriptPath = join(directory, 'fake-app-server.mjs');
const previousOpenAiKey = process.env.OPENAI_API_KEY;
const previousAccessToken = process.env.CODEX_ACCESS_TOKEN;
process.env.OPENAI_API_KEY = 'must-not-reach-codex';
process.env.CODEX_ACCESS_TOKEN = 'must-not-reach-codex';
await writeFile(scriptPath, FAKE_APP_SERVER, 'utf8');

const client = new CodexAppServerClient(process.execPath, [scriptPath]);
assert.deepEqual(mapCodexModels({
  data: [{
    id: 'gpt-5.6-sol',
    displayName: 'GPT-5.6-Sol',
    isDefault: true,
    defaultReasoningEffort: 'low',
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: 'Fast responses.' },
      { reasoningEffort: 'high', description: 'Deep reasoning.' },
    ],
  }],
}), [{
  id: 'gpt-5.6-sol',
  label: 'GPT-5.6-Sol',
  isDefault: true,
  defaultReasoningEffort: 'low',
  supportedReasoningEfforts: [
    { reasoningEffort: 'low', description: 'Fast responses.' },
    { reasoningEffort: 'high', description: 'Deep reasoning.' },
  ],
}]);
try {
  const systemHome = join(directory, '.codex');
  await mkdir(systemHome);
  const switchTo = (id: string) => writeFile(join(systemHome, 'auth.json'),
    JSON.stringify({ tokens: { account_id: id, access_token: 'fixture', refresh_token: 'fixture', id_token: 'fixture' } }));
  await switchTo('test@example.com');
  const account = await client.request('account/read', { refreshToken: false });
  assert.deepEqual(account, {
    account: { type: 'chatgpt', email: 'test@example.com', planType: 'pro' },
  });

  const beforeNotification = client.usageSession;
  await client.request('test/switchDuringRead', {});
  const refreshed = await readCodexAccount(client);
  assert.notEqual(refreshed.usageSession, beforeNotification);
  assert.equal(refreshed.usageSession, client.usageSession);
  assert.equal(refreshed.account?.email, 'test@example.com');
  await switchTo('second@example.com');
  assert.deepEqual(await client.request('account/read', { refreshToken: false }), account);
  const { readCodexUsage } = await import('./usage.ts');
  const previousSession = client.usageSession;
  const staleUsage = readCodexUsage(client, previousSession);
  await delay(20);
  client.refreshSystemLogin();
  assert.notEqual(client.usageSession, previousSession);
  assert.equal((await staleUsage).state, 'changed');
  // Cold account reads can queue behind Codex's own model catalog refresh.
  assert.deepEqual((await readCodexAccount(client)).account, {
    type: 'chatgpt', email: 'second@example.com', planType: 'pro',
  });

  let restarts = 0;
  const unsubscribe = client.onExit(() => { restarts += 1; });
  client.refreshSystemLogin();
  assert.equal(restarts, 0, 'same account keeps the running session');
  await writeFile(join(systemHome, 'auth.json'), '{"tokens":');
  assert.throws(() => client.refreshSystemLogin());
  await writeFile(join(systemHome, 'auth.json'), '{"tokens":{"account_id":"partial"}}');
  assert.throws(() => client.refreshSystemLogin());
  assert.equal(restarts, 0);
  await switchTo('test@example.com');
  client.refreshSystemLogin();
  assert.equal(restarts, 1);
  unsubscribe();
  assert.deepEqual(await client.request('account/read', { refreshToken: false }), account);

  const login = await client.startLogin('chatgpt');
  assert.deepEqual(login, {
    type: 'chatgpt', loginId: 'login-1', authUrl: 'https://auth.openai.com/test',
  });
  for (let attempt = 0; client.loginPending && attempt < 20; attempt += 1) await delay(5);
  assert.equal(client.loginPending, false, 'a fast completion must not leave stale pending login state');

  await client.startLogin('chatgptDeviceCode');
  assert.equal(client.loginPending, true, 'device login remains pending until cancelled');
  assert.throws(() => client.refreshSystemLogin(), /busy/);
  await client.cancelPendingLogins();
  assert.equal(client.loginPending, false, 'cancel-all clears pending login state across UI mounts');

  const controller = new AbortController();
  const hanging = client.request('test/hang', {}, { signal: controller.signal });
  controller.abort(new Error('cancelled by test'));
  await assert.rejects(hanging, /cancelled by test/);

  const manager = new CodexTurnManager();
  const request = {
    requestId: 'request-1',
    system: 'Use AgentEditing tools.',
    prompt: 'Read the current project.',
    projectId: 'project-1',
    model: 'gpt-5.4',
    reasoningEffort: 'high',
    askOnly: true,
    tools: [
      { name: 'ToolSearch', inputSchema: { type: 'object' } },
      { name: 'view_timeline_frames', inputSchema: { type: 'object' }, deferLoading: true },
      {
        name: 'read_project',
        description: 'Read project state',
        inputSchema: { type: 'object', properties: { section: { type: 'string' } } },
      },
    ],
  };
  const events: CodexTurnStreamEvent[] = [];
  await manager.run(client, request, (event) => {
    events.push(event);
    if (event.type === 'tool-start') {
      assert.equal(manager.settleToolResult({
        requestId: 'request-1',
        callId: event.callId,
        success: true,
        result: { projectId: 'project-1' },
      }), 'ok');
    }
  }, new AbortController().signal);

  assert.equal(manager.hasRequest('request-1'), false);
  assert.deepEqual(events.map((event) => event.type), [
    'tool-end', 'tool-start', 'tool-end', 'context-usage', 'text-delta', 'done',
  ]);
  assert.deepEqual(events[0], {
    type: 'tool-end',
    callId: 'rejected:request-1:1',
    name: 'google_drive_search',
    args: { query: 'private files' },
    result: { error: 'This AgentEditing tool call is unavailable. It was not part of this request (stale tool list, duplicate call, or malformed id). Tell the user to open the project and retry; if it persists, start a new run.' },
    success: false,
  });
  assert.deepEqual(events.find((event) => event.type === 'context-usage'), {
    type: 'context-usage',
    inputTokens: 321,
    contextWindowTokens: 272_000,
    outputTokens: 89,
    reasoningTokens: 34,
    cacheReadTokens: 200,
    noCacheInputTokens: 121,
  });
  for (const mode of ['--native', '--custom']) {
    const capableClient = new CodexAppServerClient(process.execPath, [scriptPath, mode], '0.172.0');
    const starts: string[] = [];
    const outcomes: string[] = [];
    try {
      assert.equal(await capableClient.supportsToolSearch('unknown-model', new AbortController().signal), false);
      await manager.run(capableClient, request, (event) => {
        outcomes.push(event.type);
        if (event.type !== 'tool-start') return;
        starts.push(event.name);
        manager.settleToolResult({ requestId: request.requestId, callId: event.callId, success: true, result: {} });
      }, new AbortController().signal);
      assert.deepEqual(starts, [mode === '--native' ? 'view_timeline_frames' : 'read_project']);
      assert.equal(outcomes.at(-1), 'done');
    } finally {
      capableClient.stop();
    }
  }
} finally {
  client.stop();
  if (previousOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = previousOpenAiKey;
  if (previousAccessToken === undefined) delete process.env.CODEX_ACCESS_TOKEN;
  else process.env.CODEX_ACCESS_TOKEN = previousAccessToken;
  await rm(directory, { recursive: true, force: true });
}

console.log('codex agent verification passed');
