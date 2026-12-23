// Optional integration check with a headless Chromium browser and mock IPC.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { build } from 'esbuild';

const exe = [process.env.CC_BROWSER_EXECUTABLE,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p => p && existsSync(p));
if (!exe && process.argv.includes('--if-available') && !process.env.CC_BROWSER_EXECUTABLE) {
  console.log('SKIP MCP settings integration requires Chromium (set CC_BROWSER_EXECUTABLE)');
  process.exit(0);
}
if (!exe) throw Error('Set CC_BROWSER_EXECUTABLE to a Chromium browser');
const result = await build({
  bundle: true, write: false, platform: 'browser', jsx: 'automatic',
  loader: { '.png': 'dataurl', '.svg': 'text' },
  define: { 'process.env.NODE_ENV': '"production"' },
  stdin: {
    resolveDir: process.cwd(), loader: 'tsx',
    contents: `
      import { createRoot } from 'react-dom/client';
      import { McpGuideDialog } from './src/components/settings/McpGuide';
      import { trackBridgeWindow } from './src/agent/external-bridge-window';
      import { EditorBridgeRequestError } from './src/agent/external-bridge-registration';
      const local = trackBridgeWindow('sample', 'local', new AbortController().signal);
      local.reconnectOnly();
      local.connected();
      window.bridge = local;
      window.loseWindow = () => local.disconnected(new EditorBridgeRequestError('registration', 409));
      createRoot(document.querySelector('main')).render(<McpGuideDialog onClose={() => {}}
        projectId="sample" projectName="口播测试" />);
    `,
  },
});
const browser = await chromium.launch({ executablePath: exe, headless: true });
try {
  const page = await browser.newPage({ locale: 'zh-CN' });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => route.fulfill({
    contentType: 'text/html', body: '<main style="width:540px"></main>',
  }));
  await page.goto('http://127.0.0.1:5200/#/editor/sample');
  await page.evaluate(() => {
    window.opened = [];
    window.openChatCutDesktop = {
      platform: 'win32',
      editorCredentials: async () => ({ mcpToken: 'synthetic-private-fixture', isolatedDev: true }),
      detectCodex: async () => true,
      chooseCodexWorkspace: async () => 'fixture-workspace',
      openCodex: async input => { window.opened.push(input); return true; },
    };
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copied = text; } } });
    const replies = window.replies = {
      inspect: { global: 'missing', workspace: 'unknown', cli: true, version: '0.179.0', action: 'none' },
      probe: { ready: true, online: true, editorId: 'local', manualReviewAvailable: true, toolCount: 132, instanceId: crypto.randomUUID() },
      begin: { handle: 'private', checkId: crypto.randomUUID(), expiresAt: Date.now() + 180000 },
      poll: { state: 'verified', verifiedAt: Date.now(), codex: true },
    };
    window.fetch = async (_, options) => {
      const { action } = JSON.parse(options.body);
      if (action === 'readiness') return Response.json(replies.probe);
      if (!replies[action]) throw Error('unexpected request ' + action);
      return Response.json(replies[action]);
    };
  });
  await page.addScriptTag({ content: result.outputFiles[0].text });
  const button = name => page.getByRole('button', { name, exact: true });
  const checkLaunch = button('打开 Codex 检查连接');
  const editLaunch = button('在 Codex 中继续');
  const editBlocked = async () => !await editLaunch.count() || await editLaunch.isDisabled();
  async function verifyCodex(task, canLaunch = true) {
    await button('检查连接').click();
    await button('生成一次性检查指令').click();
    await page.getByText(/已收到 Codex 验证调用/).waitFor();
    await button(task).click();
    assert.equal(await button('在 Codex 中继续').isEnabled(), canLaunch, 'a check in one conversation cannot verify an unknown new workspace');
  }
  await page.getByText(/自检通过/).waitFor();
  assert.equal(await page.evaluate(() => window.opened.length), 0);
  assert.equal(await page.getByText(/synthetic-private-fixture/).count(), 0);
  const secret = page.getByText('显示开发版请求头，含私密令牌');
  await secret.click();
  await page.getByText(/synthetic-private-fixture/).waitFor();
  await secret.click();
  await page.getByText(/synthetic-private-fixture/).waitFor({ state: 'detached' });
  assert.equal(await button('确认写入').count(), 0);
  // Reproduce a running local service with an unconfigured development MCP and
  // a pending check. Selecting a project task must still leave a working launch.
  await page.evaluate(() => {
    window.replies.poll.state = 'waiting';
    window.checks = 0;
    const fetch = window.fetch;
    window.fetch = async (url, options) => {
      if (JSON.parse(options.body).action === 'begin') window.checks++;
      return fetch(url, options);
    };
  });
  await button('检查连接').click();
  await button('生成一次性检查指令').click();
  await page.getByText(/等待客户端发送检查指令/).waitFor();
  await button('口播配片').click();
  assert(await editBlocked(), 'missing Codex entry must not launch an edit');
  assert.equal(await checkLaunch.count(), 1, 'a pending check must still be openable from a project task');
  assert(await button('选择工作目录').isVisible());
  await page.getByText('验证后交接的工程指令').waitFor();
  await page.evaluate(() => { window.replies.inspect.global = 'disabled'; });
  await checkLaunch.click();
  await page.getByText(/Codex 配置已变化/).waitFor();
  assert.equal(await page.evaluate(() => window.opened.length), 0, 'ignore stale settings even for checks');
  assert.equal(await checkLaunch.count(), 0);
  await page.evaluate(() => { window.replies.inspect.global = 'missing'; window.checks = 0; });
  await button('重新检测').click();
  await page.getByText(/自检通过/).waitFor();
  await button('检查连接').click();
  await button('生成一次性检查指令').click();
  await button('口播配片').click();
  await checkLaunch.click();
  await page.getByText(/已请求打开 Codex/).waitFor();
  assert.equal(await page.evaluate(() => window.checks), 1, 'do not replace a pending check');
  assert.deepEqual(await page.evaluate(() => window.opened), [
    { dev: true, task: 'check', checkId: await page.evaluate(() => window.replies.begin.checkId) },
  ], 'only the existing public check ID may leave this window');
  await page.evaluate(() => {
    window.openChatCutDesktop.openCodex = async () => false;
  });
  await checkLaunch.click();
  await page.getByText(/未能打开 Codex/).waitFor();
  await button('复制给其他 Agent').click();
  await page.getByText(/指令已复制/).waitFor();
  const fallback = await page.evaluate(() => window.copied);
  assert.match(fallback, /agentediting-dev.*openchatcut_status.*checkId/);
  assert.doesNotMatch(fallback, /sample|private|Bearer|expectedInstanceId|voiceover-broll/);
  await page.evaluate(() => {
    window.openChatCutDesktop.openCodex = async input => { window.opened.push(input); return true; };
  });
  await button('口播配片').click();
  await page.evaluate(() => { window.opened = []; window.replies.poll.state = 'verified'; });
  await page.getByText(/已收到 Codex 验证调用/).waitFor();
  assert(await editBlocked(), 'a callback cannot override missing configuration');
  assert(await button('复制交接指令').isEnabled());
  await page.evaluate(() => window.loseWindow());
  assert.equal(await button('在本窗口接管审核').count(), 0);
  await page.evaluate(() => window.loseWindow());
  await button('在本窗口接管审核').waitFor();
  assert(await button('复制交接指令').isDisabled());
  assert.equal(await page.evaluate(() => window.bridge.reconnectOnly()), true);
  await button('在本窗口接管审核').click();
  assert.equal(await page.evaluate(() => window.bridge.reconnectOnly()), false);
  assert.equal(await page.evaluate(() => window.bridge.reconnectOnly()), true);
  await page.evaluate(() => window.bridge.connected());
  await page.evaluate(() => { Object.assign(window.replies.inspect, {
    global: 'matching', userCredential: 'matching', processCredential: 'missing', revision: 'first',
  }); });
  await page.evaluate(() => { window.replies.probe.manualReviewAvailable = false; });
  await button('重新检测').click();
  await page.getByText(/自检通过/).waitFor();
  assert.equal(await button('在 Codex 中继续').isDisabled(), true, 'cannot request edits when manual review is absent');
  await page.evaluate(() => { window.replies.probe.manualReviewAvailable = true; });
  await button('重新检测').click();
  await page.getByText(/自检通过/).waitFor();
  await button('复制给其他 Agent').click();
  await page.getByText(/指令已复制/).waitFor();
  assert.match(await page.evaluate(() => window.copied), /agentediting-dev.*sample.*voiceover-broll.*manual/);
  assert(await editBlocked(), 'registration alone does not prove a running desktop inherited credentials');
  await checkLaunch.click();
  await page.getByText(/已收到 Codex 验证调用/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.opened.splice(0)), [
    { dev: true, task: 'check', checkId: await page.evaluate(() => window.replies.begin.checkId) },
  ]);
  assert(await editLaunch.isEnabled(), 'return to the selected task after a real Codex callback');
  await page.evaluate(() => { window.replies.probe.editorId = 'peer'; });
  await button('在 Codex 中继续').click();
  await page.getByText(/当前工程由其他窗口/).waitFor();
  assert.equal(await page.evaluate(() => window.opened.length), 0);
  await page.evaluate(() => { window.replies.probe.editorId = 'local'; });
  await button('重新检测').click();
  await page.getByText(/自检通过/).waitFor();
  await verifyCodex('口播配片');
  await page.evaluate(() => { window.replies.probe.online = false; });
  await button('在 Codex 中继续').click();
  await page.getByText(/工程已断开/).waitFor();
  assert.equal(await page.evaluate(() => window.opened.length), 0, 'do not hand off a disconnected editor');
  await page.evaluate(() => { window.replies.probe.online = true; });
  await button('重新检测').click();
  await page.getByText(/自检通过/).waitFor();
  await verifyCodex('口播配片');
  await button('在 Codex 中继续').click();
  await page.getByText(/已请求打开/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.opened), [{ dev: true, task: 'broll', projectId: 'sample',
    instanceId: await page.evaluate(() => window.replies.probe.instanceId) }]);
  await page.evaluate(() => { window.replies.poll.codex = false; });
  await button('检查连接').click();
  await button('生成一次性检查指令').click();
  await button('复制给其他 Agent').click();
  const text = await page.evaluate(() => window.copied);
  assert.match(text, /checkId/);
  assert.doesNotMatch(text, /sample|private/);
  await page.getByText(/已收到其他客户端验证调用/).waitFor();
  await button('自定义任务').click();
  assert(await editBlocked(), 'a different client cannot verify Codex');
  await page.evaluate(() => { window.replies.poll.codex = true; });
  await button('重新检测').click();
  await page.getByText('待验证', { exact: true }).waitFor();
  await verifyCodex('自定义任务');
  await page.evaluate(() => { window.replies.inspect.global = 'different'; });
  await button('在 Codex 中继续').click();
  await page.getByText(/Codex 配置已变化/).waitFor();
  assert(await editBlocked());
  assert(await button('复制给其他 Agent').isEnabled());
  await page.evaluate(() => { Object.assign(window.replies.inspect, { cli: false, global: 'unknown', userCredential: 'unknown' }); });
  await button('重新检测').click();
  await page.getByText(/请先选择“检查连接”/).waitFor();
  assert(await editBlocked());
  await verifyCodex('自定义任务', false);
  assert(await button('复制交接指令').isEnabled());
  await page.getByText('配置诊断与手动接入', { exact: true }).click();
  await button('选择工作目录').click();
  await page.getByText(/请先选择“检查连接”/).waitFor();
  assert(await editBlocked(), 'a new workspace needs its own check');
  await verifyCodex('自定义任务', false);
  await page.getByText(/请复制指令到刚才验证的对话/).waitFor();
  await button('复制交接指令').click();
  await page.getByText(/指令已复制/).waitFor();
  assert.match(await page.evaluate(() => window.copied), /sample.*expectedInstanceId=.*requireBrowser=true.*人工审核/);
  assert.equal(await page.evaluate(() => window.opened.length), 1);
  await page.evaluate(() => { Object.assign(window.replies.inspect, {
    cli: true, global: 'missing', workspace: 'matching', workspaceHeaderHelper: true,
    globalVariable: 'AGENTEDITING_DEV_MCP_TOKEN', variable: null,
  }); });
  await button('重新检测').click();
  await page.getByText(/请先选择“检查连接”/).waitFor();
  await page.getByText(/此工作区按需获取开发版凭据/).waitFor();
  assert.equal(await page.getByText(/bearer_token_env_var/).count(), 0, 'do not suggest a competing credential source');
  assert(await editBlocked(), 'the workspace credential provider is not a callback');
  await verifyCodex('自定义任务');
  await page.evaluate(() => { window.replies.inspect.workspaceRevision = 'changed'; });
  await button('在 Codex 中继续').click();
  await page.getByText(/Codex 配置已变化/).waitFor();
  assert(await editBlocked(), 'configuration drift invalidates the callback');
  await verifyCodex('自定义任务');
  await page.evaluate(() => { window.replies.probe.instanceId = crypto.randomUUID(); });
  await button('在 Codex 中继续').click();
  await page.getByText(/服务已重启/).waitFor();
  assert.equal(await page.evaluate(() => window.opened.length), 1);
  await page.evaluate(() => { Object.assign(window.replies.inspect, { cli: true, global: 'matching', userCredential: 'matching' }); });
  await button('重新检测').click();
  await page.getByText(/自检通过/).waitFor();
  await verifyCodex('自定义任务');
  await page.evaluate(() => { location.hash = '#/editor/other'; });
  await button('在 Codex 中继续').click();
  await page.getByText(/工程已切换/).waitFor();
  assert.equal(await page.evaluate(() => window.opened.length), 1);
  assert.deepEqual(errors, []);
  // Start a fresh window with a simulated installed profile. No real
  // registration or credentials are used by this browser test.
  await page.goto('http://127.0.0.1:5199/#/editor/sample');
  await page.evaluate(() => {
    window.writes = [];
    window.openChatCutDesktop = {
      platform: 'win32', detectCodex: async () => true,
      editorCredentials: async () => ({ mcpToken: 'synthetic-installed-fixture' }),
      openCodex: async () => { throw Error('unexpected launch'); },
    };
    const report = {
      version: 'test', cli: true, action: 'initialize', userCredential: 'unknown',
      global: 'missing', workspace: 'unknown', revision: 'init', blockedTools: [],
    };
    window.fetch = async (_, options) => {
      const input = JSON.parse(options.body);
      if (input.action === 'probe') return Response.json({ ready: true, online: true, editorId: 'local', manualReviewAvailable: true, instanceId: crypto.randomUUID() });
      if (input.action === 'apply') {
        window.writes.push(input.expectedAction);
        if (input.expectedAction === 'initialize') {
          Object.assign(report, { action: 'register', userCredential: 'missing', revision: 'created' });
        } else {
          Object.assign(report, { action: 'none', global: 'matching', userCredential: 'matching',
            revision: 'configured', canUndo: true, blockedTools: ['target_project'] });
        }
      } else if (input.action === 'undo') {
        window.writes.push('undo');
        Object.assign(report, { action: 'register', global: 'missing', canUndo: false, blockedTools: [] });
      } else if (input.action !== 'inspect') throw Error('Unexpected write');
      return Response.json(report);
    };
  });
  await page.addScriptTag({ content: result.outputFiles[0].text });
  await page.getByText('查看待写入的变更').click();
  assert.equal(await page.getByText(/synthetic-installed-fixture/).count(), 0);
  assert.deepEqual(await page.evaluate(() => window.writes), []);
  await button('确认创建目录').click();
  await button('确认写入').waitFor();
  assert.deepEqual(await page.evaluate(() => window.writes), ['initialize']);
  await button('确认写入').click();
  await page.getByText(/工具限制会影响/).waitFor();
  assert(await button('在 Codex 中继续').isDisabled());
  assert(await button('复制给其他 Agent').isEnabled());
  await page.getByText('撤销选项').click();
  await button('撤销本次注册').click();
  await page.getByText(/已撤销本次注册/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.writes), ['initialize', 'register', 'undo']);
  assert.deepEqual(errors, []);
  console.log('MCP panel browser checks passed: preview, clipboard, handoff, callback, refresh, target mismatch');
} finally {
  await browser.close();
}
