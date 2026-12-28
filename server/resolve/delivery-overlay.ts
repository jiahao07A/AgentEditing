import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import JSZip from 'jszip';
import { chromium, type Browser } from 'playwright-core';
import type { HandoffManifest, NativeClip } from '../../shared/resolve-handoff.ts';
import { ografFrameRate } from '../../shared/ograf.ts';
import { ffmpegBin } from '../media-binaries.ts';
import { spawnMediaProcess } from '../media-process.ts';

export function planOverlay(manifest: HandoffManifest) {
  const clips = [...manifest.clips].sort((a, b) => a.start - b.start);
  if (!clips.length) throw new Error('没有需要合成的 OGraf 片段');
  // A flattened base cannot be split into background and foreground again.
  for (const [i, clip] of clips.entries()) {
    if (i > 0 && clips[i - 1].start + clips[i - 1].length > clip.start) {
      throw new Error('暂不支持同时叠加多个原生动画');
    }
    if (manifest.media.some(m => m.enabled && m.kind === 'video' && m.track >= clip.lane + 1
      && m.start < clip.start + clip.length && clip.start < m.start + m.length)) {
      throw new Error('动画上方还有画面，无法在平面底片上还原层级');
    }
  }
  return clips;
}

export function browserPath() {
  return [process.env.CC_BROWSER_EXECUTABLE, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p => p && existsSync(p));
}

async function modules(root: string, manifest: HandoffManifest) {
  const sources: { key: string; js: string }[] = [];
  for (const { key } of manifest.designs) {
    const file = 'motion/' + key + '.ograf';
    const data = await readFile(join(root, file));
    if (createHash('sha256').update(data).digest('hex') !== manifest.files[file]) throw new Error('动画包已变化');
    const zip = await JSZip.loadAsync(data, { checkCRC32: true });
    const js = await zip.file('graphic.js')?.async('string');
    if (!js) throw new Error('动画包缺少 graphic.js');
    sources.push({ key, js });
  }
  return sources;
}

async function renderer(browser: Browser, manifest: HandoffManifest, sources: Awaited<ReturnType<typeof modules>>) {
  const { width, height } = manifest;
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block', viewport: { width, height } });
  await page.setContent(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src blob:; style-src 'unsafe-inline'">
    <style>html,body{margin:0;overflow:hidden}body>*{position:absolute;inset:0;display:block}</style>`);
  const session = await page.context().newCDPSession(page);
  await session.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
  const capture = async () => {
    const { data } = await session.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true });
    return Buffer.from(data, 'base64');
  };
  const blank = await capture();
  // Browser-side code receives only the verified module bytes and source time.
  await page.evaluate(async designs => {
    for (const { key, js } of designs) {
      const url = URL.createObjectURL(new Blob([js], { type: 'text/javascript' }));
      const { default: Graphic } = await import(url);
      URL.revokeObjectURL(url);
      customElements.define('ae-' + key, Graphic);
    }
  }, sources);
  const { numerator, denominator } = ografFrameRate(manifest.fps);
  async function render(clip: NativeClip, frame: number) {
    const timestamp = (clip.sourceIn + frame - clip.start) * 1000 * denominator / numerator;
    await page.evaluate(async ({ key, timestamp }) => {
      let element = document.body.firstElementChild as (HTMLElement & {
        load(o: object): Promise<unknown>; dispose(): Promise<void>;
        goToTime(o: { timestamp: number }): Promise<{ statusCode: number }>;
      }) | null;
      if (element?.localName !== 'ae-' + key) {
        if (element) { await element.dispose(); element.remove(); }
        element = document.createElement('ae-' + key) as NonNullable<typeof element>;
        document.body.append(element);
        await element.load({});
      }
      const result = await element.goToTime({ timestamp });
      if (result.statusCode !== 200) throw new Error('OGraf 定位失败');
      element.getBoundingClientRect();
      await document.fonts.ready;
    }, { key: clip.key, timestamp });
    return capture();
  }
  return { render, blank };
}

export async function openOverlay(root: string, manifest: HandoffManifest, concurrency: number) {
  const executablePath = browserPath();
  if (!executablePath) throw new Error('请指定本机 Chrome 或 Edge 的 CC_BROWSER_EXECUTABLE');
  const sources = await modules(root, manifest);
  const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true,
    args: ['--disable-gpu', '--disable-background-networking'] });
  try {
    const pages = await Promise.all(Array.from({ length: concurrency }, () => renderer(browser, manifest, sources)));
    return { pages, close: () => browser.close() };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

type Overlay = Awaited<ReturnType<typeof openOverlay>>;

/** Stream ordered, straight-alpha PNGs with bounded concurrency to either a
 * transparent source movie or the legacy flat-video compositor. */
export async function encodeOverlay(overlay: Overlay, fps: number, clips: NativeClip[], duration: number,
  inputs: string[], outputs: string[], signal?: AbortSignal, progress?: (done: number, total: number) => void) {
  signal?.throwIfAborted();
  const rate = ografFrameRate(fps);
  const child = spawnMediaProcess(ffmpegBin(), [
    '-nostdin', '-n', '-v', 'error', '-xerror', ...inputs, '-threads', '2', '-f', 'image2pipe',
    '-framerate', rate.numerator + '/' + rate.denominator, '-c:v', 'png', '-i', 'pipe:0', ...outputs,
  ], { signal });
  let errors = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { errors = (errors + chunk).slice(-1200); });
  child.stdout.resume();
  const closed = new Promise<void>((done, fail) => {
    child.once('error', fail);
    child.once('close', code => code === 0 && !errors ? done() : fail(new Error(errors || '视频编码失败')));
  });
  const stop = () => { void overlay.close().catch(() => undefined); };
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const writing = pipeline(async function* () {
      let index = 0;
      for (let first = 0; first < duration; first += overlay.pages.length) {
        signal?.throwIfAborted();
        const batch = overlay.pages.slice(0, duration - first).map((page, offset) => {
          const frame = first + offset;
          while (index < clips.length && frame >= clips[index].start + clips[index].length) index++;
          const clip = clips[index];
          return clip && frame >= clip.start ? page.render(clip, frame) : page.blank;
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const pictures = await Promise.race([
          Promise.all(batch),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('OGraf 渲染超时，请检查第 ' + first + ' 帧附近的动画')), 30000);
          }),
        ]).finally(() => clearTimeout(timer));
        for (const picture of pictures) yield picture;
        progress?.(first + batch.length, duration);
      }
    }, child.stdin, { signal });
    await Promise.all([writing, closed]);
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed.catch(() => undefined);
    signal?.throwIfAborted();
    throw errors ? new Error(errors) : error;
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}
