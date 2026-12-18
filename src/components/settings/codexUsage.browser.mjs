import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { build } from 'esbuild';

const bundle = await build({
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client';
    import { CodexAccountCard } from './src/components/settings/CodexAccountCard';
    import { useCodexSettings } from './src/components/settings/useCodexSettings';
    function Card() {
      const controller = useCodexSettings();
      return <CodexAccountCard controller={controller} />;
    }
    createRoot(document.querySelector('main')).render(<Card />);
  ` },
  bundle: true, write: false, platform: 'browser', jsx: 'automatic',
  define: { 'import.meta.env': '{}', 'import.meta.url': '"about:blank"', 'process.env.NODE_ENV': '"production"' },
});
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ locale: 'zh-CN', timezoneId: 'Asia/Shanghai' });
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => console.error(error.message));
  await page.setContent('<main style="width:360px"></main>');
  await page.evaluate(() => {
    let account = 'a';
    window.requests = [];
    window.fetch = async (url, init) => {
      if (url.endsWith('/status')) {
        if (init?.method === 'POST') account = 'b';
        return Response.json({ installed: true, usageSession: account,
          account: { type: 'chatgpt', email: account + '@example.org', planType: 'plus' } });
      }
      if (url.endsWith('/models')) return Response.json({ models: [] });
      if (!url.endsWith('/usage')) throw Error('Unexpected request');
      return new Promise(resolve => window.requests.push({
        session: JSON.parse(init.body).session,
        reply: body => resolve(Response.json(body)),
      }));
    };
  });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const wait = n => page.waitForFunction(count => window.requests.length === count, n);
  const reply = (i, body) => page.evaluate(([idx, result]) => window.requests[idx].reply(result), [i, body]);
  const ready = { state: 'ready', updatedAtMs: 1800000000000,
    windows: [{ minutes: 300, remaining: 68, resetsAtMs: null }, { minutes: 10080, remaining: 42, resetsAtMs: 1800000000000 }] };
  await wait(1);
  const refresh = page.getByRole('button', { name: /刷新状态|Refresh status/i });
  await refresh.click();
  await wait(2);
  assert.deepEqual(await page.evaluate(() => window.requests.map(r => r.session)), ['a', 'b']);
  await reply(1, ready);
  await page.getByText('42%').waitFor();
  await reply(0, { ...ready, windows: [{ minutes: 300, remaining: 99 }] });
  await page.waitForTimeout(50);
  assert.equal(await page.getByRole('meter').count(), 2);
  assert.ok((await page.locator('main').innerText()).includes('68%'));
  assert.ok(await page.locator('main').evaluate(node => node.scrollWidth <= node.clientWidth));
  await refresh.click();
  await wait(3);
  assert.equal(await page.getByRole('meter').count(), 0);
  await reply(2, { state: 'failed' });
  await page.getByRole('button', { name: /重试读取额度|Retry quota/i }).click();
  await wait(4);
  await reply(3, { ...ready, windows: [ready.windows[1]] });
  await page.getByText('42%').waitFor();
  assert.equal(await page.getByRole('meter').count(), 1);
  assert.ok((await page.locator('main').innerText()).includes('b@example.org'));
  const slow = await browser.newPage();
  await slow.setContent('<main></main>');
  await slow.evaluate(() => {
    window.reads = 0;
    window.fetch = async url => {
      if (!url.endsWith('/status')) return Response.json({ models: [] });
      if (++window.reads === 1) return Response.json({ installed: true, loginPending: true });
      await new Promise(resolve => setTimeout(resolve, 1700));
      return Response.json({ installed: true, loginPending: false,
        account: { type: 'chatgpt', email: 'slow@example.org' } });
    };
  });
  await slow.addScriptTag({ content: bundle.outputFiles[0].text });
  await slow.getByText('slow@example.org').waitFor({ timeout: 5500 });
  await slow.waitForTimeout(1600);
  assert.equal(await slow.evaluate(() => window.reads), 2, 'slow polls must not overlap or continue after login');
  console.log('Codex settings: refresh, stale responses, retry, single window and slow login passed');
} finally {
  await browser.close();
}
