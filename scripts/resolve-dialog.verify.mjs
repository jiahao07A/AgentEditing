// Exercise the real export dialog without starting Resolve or writing a handoff.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const exe = [process.env.CC_BROWSER_EXECUTABLE, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(path => path && existsSync(path));
if (!exe && process.argv.includes('--if-available') && !process.env.CC_BROWSER_EXECUTABLE) {
  console.log('SKIP Resolve dialog integration requires Chromium (set CC_BROWSER_EXECUTABLE)');
  process.exit(0);
}
if (!exe) throw Error('Set CC_BROWSER_EXECUTABLE to a Chromium browser');

const bundle = await build({
  bundle: true, write: false, platform: 'browser', jsx: 'automatic', minify: true,
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.DEV': 'false', 'import.meta.env.PROD': 'true' },
  loader: { '.glsl': 'text', '.frag': 'text', '.vert': 'text', '.svg': 'dataurl', '.md': 'text', '.css': 'empty' },
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client';
    import { ExportDialog } from './src/export/ExportDialog';
    import { createExportJobStore } from './src/export/backgroundExportStore';
    import { initSkins } from './src/skins';
    initSkins();
    const state = { id:'timeline', name:'Demo', width:1920, height:1080, fps:30, selectedId:null,
      items:[{ id:'title', track:'V1', kind:'motion-graphic', name:'Title', startFrame:0,
        durationInFrames:100, code:'const Title = () => <div>Title</div>' }],
      tracks:{V2:{hidden:true}}, trackOrder:['V1','V2'] };
    const project = { id:'p', name:'Test', activeTimelineId:state.id, timelines:[state], assets:[] };
    const pick = async () => ({grantId:'a'.repeat(32), label:'Exports'});
    window.checks = [];
    window.runs = [];
    window.openChatCutDesktop = { platform:'win32', restoreExportDirectory:pick, selectExportDirectory:pick,
      resolveHandoff: {
        async check(request) {
          window.checks.push(request.direct);
          return {connection:'ready', sources:1, designs:1, fallback:0, issues:[]};
        },
        async cancel() {}, async deliver() { throw Error('Unexpected secondary composition'); },
        async run(id, request, progress) {
          window.runs.push(request);
          progress({ phase: 'prepare', done: 30, total: 120 });
          await new Promise(resolve => { window.finishExport = resolve; });
          return {folder:'demo', native:0, designs:1, rendered:1, warnings:[]};
        },
      },
    };
    createRoot(document.getElementById('root')).render(<ExportDialog project={project} state={state}
      projectId={project.id} projectName={project.name} exportJobs={createExportJobStore()} onClose={() => {}} />);
  ` },
});

const browser = await chromium.launch({ executablePath: exe, headless: true });
try {
  const page = await browser.newPage({ offline: true, locale: 'zh-CN' });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => route.request().isNavigationRequest()
    ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' })
    : route.abort());
  await page.goto('https://dialog.test/');
  await page.addStyleTag({ path: 'src/index.css' });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const button = name => page.getByRole('button', { name, exact: true });
  await page.locator('#cc-export-tab-xml').click();
  await button('达芬奇').click();
  for (const direct of [true, false, true]) {
    await button(direct ? '达芬奇直出' : '原生动画（实验）').click();
    await page.getByText('已连接，可新建工程').waitFor();
    assert.equal(await button('合成达芬奇底片').count(), direct ? 0 : 1);
    for (const [width, height] of [[1024, 600], [1280, 720], [1366, 768], [1920, 1080]]) {
      await page.setViewportSize({ width, height });
      // Clicking first would let Playwright auto-scroll a clipped button into view.
      const visible = await button('生成交接包').evaluate(node => {
        const dialog = node.closest('[role=dialog]');
        const panel = dialog.getBoundingClientRect();
        const rect = node.getBoundingClientRect();
        const content = dialog.querySelector('.cc-export-content');
        content.scrollTop = content.scrollHeight;
        const status = content.querySelector('[role=status]').getBoundingClientRect();
        const reachable = status.bottom <= content.getBoundingClientRect().bottom + 1;
        const stationary = node.getBoundingClientRect().bottom === rect.bottom;
        content.scrollTop = 0;
        return rect.top >= panel.top && rect.bottom <= panel.bottom && rect.bottom <= innerHeight
          && reachable && stationary && content.scrollWidth === content.clientWidth
          && node.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
      });
      assert.ok(visible, `Resolve action clipped at ${width}×${height}, direct=${direct}`);
    }
  }
  await page.getByRole('checkbox', { name: /导出后在达芬奇中新建工程/ }).check();
  await button('导出并打开').click();
  await page.waitForFunction(() => window.runs.length > 0);
  // No new frame reports while encoding. Elapsed time must still tick.
  await page.getByRole('progressbar').getByText(/^已用 (?!00:00)/).waitFor({ timeout: 3500 });
  await page.evaluate(() => window.finishExport());
  await page.getByRole('progressbar', {name: '导出完成'}).waitFor();
  assert.deepEqual(await page.evaluate(() => window.checks), [true, false, true]);
  const runs = await page.evaluate(() => window.runs.map(request =>
    [request.direct, request.openInResolve, request.fallback, request.includeHiddenTracks, request.state.items.length]));
  assert.deepEqual(runs, [[true, true, true, false, 1]]);
  assert.equal(await page.evaluate(() => window.runs[0].projectId), 'p');
  assert.deepEqual(errors, []);
  console.log('Resolve dialog visibility, mode switching and direct export request passed');
} finally {
  await browser.close();
}
