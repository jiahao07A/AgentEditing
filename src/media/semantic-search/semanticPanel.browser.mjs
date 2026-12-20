// Run from the repo root with node src/media/semantic-search/semanticPanel.browser.mjs.
// Real controls, isolated browser storage, simulated catalog and model loading.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const { outputFiles } = await build({
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client';
    import { SemanticSearchControls } from './src/media/semantic-search/SemanticSearchControls';
    import { SemanticModelPackPane } from './src/components/settings/SemanticModelPackPane';
    import { SemanticClient } from './src/media/semantic-search/semanticClient';
    import { useSemanticProject } from './src/media/semantic-search/semanticSelection';
    import { SEMANTIC_LARGE_CANDIDATE } from './shared/vector-inference-contract';
    import { initSkins, applySkin } from './src/skins';
    import { setLocale } from './src/i18n/locale';
    import { ensureLocaleDict } from './src/i18n/dictRegistry';
    initSkins();
    setLocale('zh');
    window.applySkin = applySkin;
    window.setLocale = async locale => { await ensureLocaleDict(locale); setLocale(locale); };
    window.openChatCutDesktop = { projectStore: async () =>
      ({ ok: true, found: false, semanticVectors: { records: [], next: null } }) };
    SemanticClient.prototype.load = async function (_, progress) {
      if (window.holdLoad) {
        window.reportLoad = progress;
        await new Promise(resolve => { window.finishLoad = resolve; });
      }
      this.loaded = true;
    };
    const sample = new Float32Array(512);
    sample[0] = 1;
    SemanticClient.prototype.embedImage = () => new Promise(resolve => {
      window.finishAnalysis = () => resolve(sample);
    });
    SemanticClient.prototype.embedText = async () => sample;
    SemanticClient.prototype.findDuplicateAssets = async () => [];
    const scope = { fps: 30, usedAssetIds: new Set(), folders: [] };
    const assets = [{ kind: 'image', id: 'v1', name: '日落.png', durationInFrames: 90,
      src: document.createElement('canvas').toDataURL() }];
    const root = createRoot(document.getElementById('root'));
    const onResultsChange = results => { window.resultIds = results?.map(hit => hit.assetId) ?? null; };
    function Project({ id, clips, settings }) {
      useSemanticProject(id, clips, 30);
      return <>
        <SemanticSearchControls scope={scope} scopeId={id} assets={clips} onResultsChange={onResultsChange} openRequest={1} />
        {settings && <SemanticModelPackPane />}
      </>;
    }
    root.render(<Project id="test" clips={assets} />);
    window.showModels = () => root.render(<SemanticModelPackPane />);
    window.testDecode = () => root.render(<Project id="decode" clips={[{...assets[0], src:'/image.png'}]} />);
    window.testImport = more => root.render(<Project id="import" clips={more ? [...assets, {...assets[0], id:'v2'}] : assets} />);
    window.testPending = () => {
      localStorage.setItem('cc.semanticSlot.pending', 'next');
      localStorage.setItem('cc.semanticLocal.pending', 'pending~next');
      localStorage.setItem('cc.semanticPolicy.pending~next', 'dense1:15:12:96:60');
      localStorage.setItem('cc.semanticFence.pending~next', '');
      window.finishAnalysis = null;
      root.render(<Project id="pending" clips={assets} />);
    };
    window.testSwitch = () => {
      window.openChatCutDesktop.inference = {};
      window.largeId = SEMANTIC_LARGE_CANDIDATE.id;
      root.render(<Project id="switch" clips={[]} settings />);
    };
  ` },
  bundle: true, write: false, outdir: 'out', platform: 'browser', jsx: 'automatic',
  define: { 'import.meta.url': '"about:blank"', 'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"' },
});
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ viewport: { width: 850, height: 800 }, deviceScaleFactor: 1.5 });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  let status = 'unavailable', bytesDone = 71300000;
  let largeStatus = 'absent', failImage = true;
  const id = 'visual-semantics-lite', sizeBytes = 178225758;
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body:
      '<style>body,button,input,select{font-family:Microsoft YaHei,sans-serif}body{color:var(--cc-text)}</style><div id="root"></div>' });
    if (url.pathname === '/image.png') return failImage ? route.abort() : route.fulfill({
      contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
    });
    if (!url.pathname.startsWith('/api/model-packs')) return route.abort();
    if (status === 'unavailable') return route.fulfill({ status: 503, json: { error: 'unavailable' } });
    if (url.pathname.endsWith('/download')) {
      if (route.request().postDataJSON().id === 'visual-semantics-large') largeStatus = 'installed';
      else status = 'downloading';
    }
    if (url.pathname.endsWith('/cancel')) status = 'absent';
    const task = { id, status, bytesDone, bytesTotal: sizeBytes };
    return route.fulfill({ json: { task, packs: [{ id, status, task, sizeBytes, installedBytes: 0,
      recommendedMemoryBytes: 2 ** 30, error: status === 'error' ? 'network error' : undefined },
      { id: 'visual-semantics-large', status: largeStatus, sizeBytes, installedBytes: 0, recommendedMemoryBytes: 2 ** 30 }] } });
  });
  await page.goto('http://localhost/');
  await page.addStyleTag({ content: outputFiles.find(f => f.path.endsWith('.css')).text });
  await page.addScriptTag({ content: outputFiles.find(f => f.path.endsWith('.js')).text });
  const panel = page.getByRole('dialog');
  const wait = text => page.getByText(text, { exact: true }).first().waitFor();
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const update = () => page.evaluate(() => window.dispatchEvent(new Event('cc:model-pack-catalog-change')));
  async function capture(name) {
    assert.ok(await panel.evaluate(el => [el, ...el.querySelectorAll('.cc-semantic-body, footer, select')]
      .every(node => node.scrollWidth <= node.clientWidth + 1)));
    if (process.argv[2]) await panel.screenshot({ path: process.argv[2] + '/' + name + '.png' });
  }
  await wait('无法读取模型状态');
  status = 'absent';
  await click('重新检查');
  await wait('模型未安装');
  await capture('setup');
  status = 'installed';
  await update();
  await wait('已安装，未启用');
  assert.equal(await panel.getByText('下载并启用').count(), 0);
  await capture('installed');
  status = 'absent';
  await update();
  await wait('模型未安装');
  await page.getByRole('textbox').fill('关键词');
  await click('搜索');
  await wait('没有匹配的台词。请确认素材已有转写，或换个关键词。');
  await click('清空搜索');
  await click('下载并启用');
  await wait('71.3 / 178.2 MB · 40%');
  await click('关闭');
  await click('语义搜索');
  await wait('71.3 / 178.2 MB · 40%');
  await capture('download');
  await click('取消下载');
  await wait('模型未安装');
  status = 'error';
  await update();
  await wait('模型安装失败');
  await click('重新下载');
  await wait('正在下载模型');
  bytesDone = sizeBytes;
  await update();
  await wait('下载完成，正在校验并安装…');
  // Do not notify the UI of recovery. It must retry a failed poll by itself.
  status = 'unavailable';
  await wait('无法读取模型状态');
  assert.ok(await page.getByRole('button', { name: '取消下载' }).isEnabled());
  await page.evaluate(() => { window.holdLoad = true; });
  status = 'installed';
  await page.waitForFunction(() => !!window.finishLoad);
  assert.equal(await panel.locator('progress').getAttribute('value'), null);
  await page.evaluate(() => window.reportLoad(42));
  await wait('42%');
  assert.equal(await panel.locator('progress').getAttribute('value'), '42');
  await page.evaluate(() => window.reportLoad(NaN));
  await panel.locator('progress:not([value])').waitFor();
  await page.evaluate(() => { window.holdLoad = false; window.finishLoad(); });
  await wait('模型已启用，待分析素材');
  assert.ok(await page.getByRole('button', { name: '仅画面' }).isDisabled());
  await capture('enabled');
  await click('开始分析（1）');
  await wait('正在分析画面…');
  await page.waitForFunction(() => !!window.finishAnalysis);
  await capture('analyzing');
  await page.evaluate(() => window.finishAnalysis());
  await wait('已分析 1 / 1 个素材');
  await capture('ready');
  await click('仅画面');
  await page.getByRole('textbox').fill('日落');
  await click('搜索');
  await wait('日落.png');
  await click('仅画面');
  assert.ok(await panel.getByText('日落.png').isVisible());
  assert.deepEqual(await page.evaluate(() => window.resultIds), ['v1']);
  await page.getByRole('textbox').press('Control+a');
  await page.getByRole('textbox').press('Backspace');
  await page.waitForFunction(() => window.resultIds === null);
  assert.equal(await panel.getByText('日落.png').count(), 0);
  await page.getByRole('textbox').fill('日落');
  await click('搜索');
  await wait('日落.png');
  await click('清空搜索');
  await click('仅转写');
  await page.getByText('筛选范围', { exact: false }).click();
  await click('重置范围');
  assert.equal(await page.getByRole('button', { name: '仅转写' }).getAttribute('aria-pressed'), 'true');
  await page.evaluate(() => localStorage.setItem('cc.semanticSamplingConfig', JSON.stringify({ relativeFloor: 0.855 })));
  await click('搜索设置');
  await panel.getByRole('spinbutton').first().fill('30');
  await click('保存设置');
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem('cc.semanticSamplingConfig')));
  assert.equal((await saved()).resultLimit, 30);
  assert.equal((await saved()).relativeFloor, 0.855);
  await click('搜索设置');
  await capture('settings');
  await page.getByText('高级匹配与查重').click();
  const floor = panel.getByRole('spinbutton', { name: /与最高分/ });
  await floor.fill('');
  await page.getByText('高级匹配与查重').click();
  await click('保存设置');
  await panel.getByRole('alert').waitFor();
  assert.ok(await floor.evaluate(input => input === document.activeElement));
  assert.equal((await saved()).relativeFloor, 0.855);
  await floor.fill('0.855');
  await page.getByText('高级匹配与查重').click();
  await page.getByText('高级画面分析').click();
  await page.setViewportSize({ width: 340, height: 445 });
  await page.evaluate(() => window.applySkin('latte'));
  await panel.locator('select').first().scrollIntoViewIfNeeded();
  await capture('advanced');
  await panel.locator('select').first().selectOption('fast');
  await page.getByText('长视频起始时长（秒）').waitFor();
  await click('保存设置');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('cc.semanticSamplingConfig')).enhanced), false);
  await click('搜索设置');
  await page.evaluate(() => window.setLocale('en'));
  await wait('Search settings');
  await page.evaluate(() => window.setLocale('zh'));
  await wait('搜索设置');
  await click('恢复默认');
  await click('取消');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('cc.semanticSamplingConfig')).enhanced), false);
  await page.evaluate(() => window.showModels());
  await wait('已安装');
  status = 'downloading';
  bytesDone = 71300000;
  await update();
  await wait('71.3 / 178.2 MB · 40%');
  await click('取消下载');
  await wait('模型未安装');
  await page.setViewportSize({ width: 850, height: 800 });
  status = 'installed';
  await page.evaluate(() => {
    localStorage.removeItem('cc.semanticSamplingConfig');
    window.finishAnalysis = null;
    window.testDecode();
  });
  await click('启用画面搜索');
  await click('开始分析（1）');
  await wait('有 1 个素材无法解码，已跳过');
  await click('搜索设置');
  await page.getByRole('button', { name: /精细/ }).click();
  await click('保存设置');
  await panel.getByText('按原设置补建并重试').waitFor();
  assert.ok(await panel.locator('button.primary', { hasText: '重新分析全部素材' }).isVisible());
  failImage = false;
  await click('重新分析全部素材');
  await page.waitForFunction(() => !!window.finishAnalysis);
  assert.ok(await page.evaluate(() => localStorage.getItem('cc.semanticRebuild.decode~next')?.startsWith('dense1:1:240:240:60@')));
  await page.evaluate(() => window.finishAnalysis());
  await wait('已分析 1 / 1 个素材');

  // If the pending slot is ~next, the staging guard can require a supplement first.
  await page.evaluate(() => window.testPending());
  await click('启用画面搜索');
  await wait('按原设置补建并重试');
  await click('重新分析全部素材');
  await panel.getByRole('alert').filter({ hasText: '本地索引尚未同步' }).waitFor();
  assert.equal(await panel.getByText('重新启用').count(), 0);
  await click('按原设置补建并重试');
  await page.waitForFunction(() => !!window.finishAnalysis);
  await page.evaluate(() => window.finishAnalysis());
  await wait('已分析 1 / 1 个素材');
  await wait('重新分析全部素材');
  assert.equal(await page.evaluate(() => localStorage.getItem('cc.semanticLocal.pending')), null);
  assert.equal(await panel.getByRole('alert').count(), 0);

  // Importing a clip cancels the first analysis before refresh has run.
  await page.evaluate(() => {
    localStorage.removeItem('cc.semanticSamplingConfig');
    window.finishAnalysis = null;
    window.testImport(false);
  });
  await click('启用画面搜索');
  await click('开始分析（1）');
  await page.waitForFunction(() => !!window.finishAnalysis);
  await page.evaluate(() => window.testImport(true));
  await wait('模型已启用，待分析素材');
  await page.evaluate(() => window.finishAnalysis());
  await click('搜索设置');
  await page.getByRole('button', { name: /精细/ }).click();
  await click('保存设置');
  await wait('重新分析全部素材');
  await wait('按原设置补建并重试');

  // Keep both entry points alive while the active Base model is not polling.
  await page.evaluate(() => window.testSwitch());
  await click('启用画面搜索');
  await wait('请先导入视频或图片');
  await click('下载并校验');
  await click('分析素材并切换模型');
  await page.getByText('高清模型 · Large 336').locator('..').getByText('当前工程已选用').waitFor();
  await click('语义搜索');
  await panel.getByText('高清模型 · Large 336').waitFor();
  assert.ok(await page.evaluate(() => localStorage.getItem('cc.semanticModel.switch') === window.largeId));
  assert.deepEqual(errors, []);
  console.log('Semantic panel browser checks passed');
} finally {
  await browser.close();
}
