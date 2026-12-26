import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import JSZip from 'jszip';
import { chromium } from 'playwright-core';
import { compileOGraf } from './ograf-compiler.ts';
import { designFrame } from '../../shared/ograf.ts';
import { buildOGrafDesign } from '../../src/export/ograf/design.ts';

const state = { width: 360, height: 640, fps: 30000 / 1001, items: [], selectedId: null };
const item = {
  id: 'split', track: 'V1', kind: 'motion-graphic' as const, name: 'split', startFrame: 300,
  durationInFrames: 41, designDurationInFrames: 200, srcInFrame: 108, width: 360, height: 640,
  code: 'const Demo = ({item}) => <AbsoluteFill><svg><text mixBlendMode="screen">{item.props.label}/{useCurrentFrame()}/{useVideoConfig().durationInFrames}</text></svg></AbsoluteFill>',
  props: { label: '标题' },
};
const design = buildOGrafDesign(item, state);
assert.deepEqual(design.rate, { numerator: 30000, denominator: 1001 });
assert.equal(designFrame(1001, design), 30);
assert.equal(designFrame(999999, design), 199);
assert.equal(designFrame(-1, design), 0);
assert.equal(design.key, buildOGrafDesign({ ...item, srcInFrame: 0, durationInFrames: 12 }, state).key);
assert.throws(() => buildOGrafDesign({ ...item, srcInFrame: 199 }, state), /超出/);
const compiled = await compileOGraf(design);
assert.equal(compiled.kind, 'native');
const reused = await compileOGraf(design);
assert.equal(reused.kind, 'native');
assert.deepEqual(reused.bytes, compiled.bytes);
reused.bytes.fill(0);
const third = await compileOGraf(design);
assert.equal(third.kind, 'native');
assert.deepEqual(third.bytes, compiled.bytes);
const changed = await compileOGraf({ ...design, props: { label: '不同内容' } });
assert.equal(changed.kind, 'native');
assert.notDeepEqual(changed.bytes, compiled.bytes);
const running = new AbortController();
const work = compileOGraf(design, { signal: running.signal, timeoutMs: 10000 });
running.abort();
await assert.rejects(work, { name: 'AbortError' });
const zip = await JSZip.loadAsync(compiled.bytes, { checkCRC32: true });
const manifest = JSON.parse(await zip.file(design.key + '.ograf.json')!.async('string'));
assert.equal(manifest.v_bmd.duration, 200 * 1001 / 30000);
assert.equal(manifest.supportsNonRealTime, true);
assert.equal(manifest.renderRequirements[0].resolution.height.ideal, 640);
const js = await zip.file(manifest.main)!.async('string');
const stateful = await compileOGraf({ ...design, code: `
  let count = 0;
  const { max } = Math;
  const Demo = ({item}) => {
    count++;
    const fixed = random('repeat');
    const labels = Array.from({ length: 3 }, (_, i) => item.props.label + (i + 1));
    let total = 0;
    for (let i = 0; i < labels.length; i++) total += i;
    return <div><span data-value={fixed}>{labels[max(0, 1)]}/{count}/{total}/{useCurrentFrame()}</span></div>;
  };
` });
assert.equal(stateful.kind, 'native');
const statefulZip = await JSZip.loadAsync(stateful.bytes, { checkCRC32: true });
const statefulJs = await statefulZip.file('graphic.js')!.async('string');
for (const [body, kind] of [
  ['<Img src={item.props.url}/>', 'fallback'],
  ['<Sequence><Video /></Sequence>', 'fallback'],
  ['<canvas/>', 'fallback'],
  ['<div>{Math.random()}</div>', 'fallback'],
  ['<div>{random(null)}</div>', 'fallback'],
  ['<div>{random()}</div>', 'blocked'],
  ['<div>{random(4)}</div>', 'native'],
  ['<div>{window.location.href}</div>', 'blocked'],
  ['<iframe/>', 'blocked'],
  ['<Video src={process.env.SECRET}/>', 'blocked'],
  ['{ const Tag = item.props.tag; return <Tag/>; }', 'blocked'],
]) {
  const output = await compileOGraf({ ...design, code: 'const Demo=({item}) => ' + body });
  assert.equal(output.kind, kind, body);
}
await assert.rejects(compileOGraf(design, { timeoutMs: 1 }), /超时/);
await assert.rejects(compileOGraf(design, { signal: AbortSignal.abort() }), { name: 'AbortError' });

const executablePath = [process.env.CC_BROWSER_EXECUTABLE, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p => p && existsSync(p));
if (executablePath) {
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ offline: true, viewport: { width: 360, height: 640 } });
    const values = await page.evaluate(async source => {
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      const { default: Graphic } = await import(url);
      customElements.define('ae-graphic', Graphic);
      const el = new Graphic();
      document.body.append(el);
      await el.load({});
      await el.setActionsSchedule({ schedule: [] });
      const result = [];
      for (const frame of [0, 108, 199, 199, 30, 108, 0, 199]) {
        await el.goToTime({ timestamp: frame * 1001 / 30 });
        const text = el.shadowRoot.querySelector('text');
        result.push(text.textContent + '/' + text.style.mixBlendMode);
      }
      await el.dispose();
      URL.revokeObjectURL(url);
      return result;
    }, js);
    assert.deepEqual(values, [0, 108, 199, 199, 30, 108, 0, 199].map(frame => '标题/' + frame + '/200/screen'));
    const repeats = await page.evaluate(async source => {
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      const { default: Graphic } = await import(url);
      customElements.define('ae-stateful', Graphic);
      const el = new Graphic();
      document.body.append(el);
      await el.load({});
      const result = [];
      for (const frame of [8, 1, 8, 8, 0]) {
        await el.goToTime({ timestamp: frame * 1001 / 30 });
        const span = el.shadowRoot.querySelector('span');
        result.push({ text: span.textContent, value: span.dataset.value });
      }
      await el.dispose();
      URL.revokeObjectURL(url);
      return result;
    }, statefulJs);
    assert.deepEqual(repeats.map(item => item.text), [8, 1, 8, 8, 0].map(frame => '标题2/1/3/' + frame));
    assert.equal(new Set(repeats.map(item => item.value)).size, 1);
    assert.ok(Number.isFinite(Number(repeats[0].value)));
    console.log('OGraf offline Chromium seek OK');
  } finally { await browser.close(); }
} else console.log('SKIP offline browser check (set CC_BROWSER_EXECUTABLE)');
console.log('OGraf package, timebase, compatibility, rejection, cancellation OK');
