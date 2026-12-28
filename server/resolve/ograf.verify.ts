import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import JSZip from 'jszip';
import { chromium } from 'playwright-core';
import { compileOGraf } from './ograf-compiler.ts';
import { transpileOGraf } from './ograf-template.ts';
import { designFrame } from '../../shared/ograf.ts';
import { buildOGrafDesign } from '../../src/export/ograf/design.ts';
import { GOOGLE_FONT_CATALOG } from '../../src/fonts/googleFontCatalog.ts';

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
for (const [body, props, family] of [
  ['<div style={{fontFamily:"Smiley Sans"}}/>', {}, 'Smiley Sans'],
  ['<div style={{fontFamily:"Noto Serif SC"}}/>', {}, 'Noto Serif SC'],
  ['<svg><text fontFamily="Pinyon Script">Title</text></svg>', {}, 'Pinyon Script'],
  ['<div style={{font:\'italic 24px / 36px Arial, "Pinyon Script", cursive\'}}/>', {}, 'Pinyon Script'],
  ['<div style={{fontFamily:"霞鹜文楷"}}/>', {}, 'LXGW WenKai TC'],
  ['<svg><text fontFamily="得意黑">标题</text></svg>', {}, 'Smiley Sans'],
  ['<svg><text fontFamily={item.props.theme.titleFont}/></svg>', { theme: { titleFont: 'Arial, "SmileySans", sans-serif' } }, 'Smiley Sans'],
  ['<div style={{fontFamily:`"思源黑体", sans-serif`}}/>', {}, 'Noto Sans SC'],
] as const) {
  const result = await compileOGraf({ ...design, props, code: 'const Demo=({item}) => ' + body });
  assert.equal(result.kind, 'fallback', body);
  assert.ok(result.reason.includes(family), result.reason);
}
for (const code of [
  'const Demo=({item}) => <div style={{fontFamily:item.props.fontFamily || "Smiley Sans"}}/>',
  'const Demo=({item}) => { const face = "Smiley Sans"; return <div style={{fontFamily:face}}/>; }',
  'const Demo=({item}) => <svg><text fontFamily={useCurrentFrame() ? "Smiley Sans" : "Arial"}/></svg>',
]) {
  const result = await compileOGraf({ ...design, code });
  assert.ok(result.kind !== 'native', code);
  assert.match(result.reason, /Smiley Sans/, code);
}
const defaultFont = 'const Demo=({item}) => <svg><text fontFamily={item.props.fontFamily || "Smiley Sans"}/></svg>';
for (const face of GOOGLE_FONT_CATALOG) {
  for (const family of [face.family, ...face.aliases]) {
    const result = transpileOGraf(defaultFont, { fontFamily: family });
    assert.ok(result.reasons.some(reason => reason.includes(face.family)), family);
  }
}
assert.equal((await compileOGraf({ ...design, code: defaultFont, props: { fontFamily: 'Arial' } })).kind, 'native');
const unusedFont = 'const Demo=({item}) => { const titleFont = "Smiley Sans"; return <div>{item.props.label}</div>; }';
assert.equal((await compileOGraf({ ...design, code: unusedFont, props: { fontFamily: 'Smiley Sans' } })).kind, 'native');
const pie = JSON.parse(readFileSync('assets/templates/openchatcut-templates.json', 'utf8'))
  .find((preset: { name: string }) => preset.name === 'Pie Chart - User Sources');
assert.ok(pie);
const pieResult = await compileOGraf({ ...design, code: pie.code, props: pie.props });
assert.ok(pieResult.kind !== 'native');
assert.match(pieResult.reason, /Noto Sans SC/);
assert.equal((await compileOGraf({ ...design, code: pie.code, props: { ...pie.props, titleFont: 'Arial' } })).kind, 'native');
assert.equal((await compileOGraf({ ...design, code: 'const Demo=({item}) => <svg><text fontFamily={false ? "Smiley Sans" : "Arial"}/></svg>' })).kind, 'native');
for (const [declaration, props, expected] of [
  ['const {fontFamily} = item.props', { fontFamily: 'Smiley Sans' }, true],
  ['const {titleFont: fontFamily} = item.props', { titleFont: '得意黑' }, true],
  ['const {fontFamily = "Smiley Sans"} = item.props', {}, true],
  ['const {titleFont: fontFamily = "Smiley Sans"} = item.props', { titleFont: 'Arial' }, false],
  ['const {fontFamily = "Smiley Sans"} = item.props', { fontFamily: null }, false],
  ['const {fontFamily, titleFont} = item.props', { fontFamily: 'Arial', titleFont: 'Smiley Sans' }, false],
  ['const props = {}; const {fontFamily} = props', { fontFamily: 'Smiley Sans' }, false],
  ['const props = item.props || {}; const {titleFont: fontFamily} = props', { titleFont: 'Smiley Sans' }, true],
  ['const theme = {titleFont: "Arial"}; const {titleFont: fontFamily = "Smiley Sans"} = theme', {}, false],
  ['const theme = {titleFont: "Smiley Sans"}; const {titleFont: fontFamily = "Arial"} = theme', {}, true],
  ['const theme = {titleFont: null}; const {titleFont: fontFamily = "Smiley Sans"} = theme', {}, false],
  ['const theme = {titleFont: undefined}; const {titleFont: fontFamily = "Smiley Sans"} = theme', {}, true],
  ['const theme = {titleFont: "Arial", titleFont: "Smiley Sans"}; const {titleFont: fontFamily} = theme', {}, true],
  ['const theme = {titleFont: useCurrentFrame()}; const {titleFont: fontFamily = "Smiley Sans"} = theme', {}, true],
  ['const theme = {titles: {font: "Smiley Sans"}}; const fontFamily = theme.titles.font', {}, true],
] as const) {
  const code = 'const Demo=({item}) => {' + declaration + '; return <svg><text fontFamily={fontFamily}>文字</text></svg>; }';
  const { reasons } = transpileOGraf(code, props);
  assert.equal(reasons.some(reason => reason.includes('Smiley Sans')), expected, declaration);
}
for (const [font, expected] of [
  ['36px Smiley Sans', true],
  ['bold 1.2em/1.5 "得意黑", sans-serif', true],
  ['italic 700 32px / 40px Arial, "SmileySans"', true],
  ['16px system-ui, sans-serif', false],
] as const) {
  const code = 'const Demo=({item}) => <div style={{font:' + JSON.stringify(font) + '}}/>';
  const { reasons } = transpileOGraf(code, {});
  assert.equal(reasons.some(reason => reason.includes('Smiley Sans')), expected, font);
}
assert.throws(() => transpileOGraf(
  'const Demo=({item}) => {const {fontFamily} = item.props; return <div style={{fontFamily}}/>; }',
  { fontFamily: 'Smiley Sans' },
), /动态属性.*Smiley Sans/);
assert.throws(() => transpileOGraf(
  'const Demo=({item}) => {const {fontFamily} = item.props; return <svg><text fontFamily={fontFamily}>{item.props[item.props.key]}</text></svg>; }',
  { fontFamily: 'Smiley Sans', key: 'label' },
), /动态属性.*Smiley Sans/);
const nestedFont = { theme: { fontFamily: 'Smiley Sans' } };
for (const code of [
  'const Demo=({item}) => { const {theme:{fontFamily}}=item.props; return <svg><text fontFamily={fontFamily}/></svg>; }',
  'const Demo=({item:{props:{theme:{fontFamily}}}}) => <svg><text fontFamily={fontFamily}/></svg>',
  'const Demo=({item:{props:{theme:{fontFamily:face="Smiley Sans"}}}}) => <svg><text fontFamily={face}/></svg>',
]) {
  assert.match(transpileOGraf(code, nestedFont).reasons.join(' '), /Smiley Sans/);
  assert.deepEqual(transpileOGraf(code, { theme: { fontFamily: 'Arial' } }).reasons, []);
}
assert.match(transpileOGraf(
  'const Demo=({item:{props:{fontFamily}}}) => <svg><text fontFamily={fontFamily}/></svg>',
  { fontFamily: 'Smiley Sans' },
).reasons.join(' '), /Smiley Sans/);
assert.throws(() => transpileOGraf(
  'const Demo=({item}) => { const {titleFont}=item.props; return <div style={{fontFamily:`${titleFont}, sans-serif`}}/>; }',
  { titleFont: 'Smiley Sans' },
), /动态属性.*Smiley Sans/);
const dynamicFont = await compileOGraf({ ...design, props: { fontFamily: 'Smiley Sans' },
  code: 'const Demo=({item}) => <div style={{fontFamily:item.props.fontFamily}}/>' });
assert.equal(dynamicFont.kind, 'blocked');
assert.match(dynamicFont.reason, /动态属性.*Smiley Sans/);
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
  ['<div style={{fontFamily:"Arial, system-ui, sans-serif"}}>Smiley Sans</div>', 'native'],
  ['<div style={{fontFamily:"Smiley Sans"}}>{window.location.href}</div>', 'blocked'],
  ['<div style={{fontFamily:"Smiley Sans"}}>{item.props.labels[useCurrentFrame()]}</div>', 'blocked'],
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
    // A font assembled by a helper may be invisible to the static check.
    // Validate the actual rendered value, including changes after frame zero.
    for (const [family, pattern] of [
      ['Smiley Sans', /内置字体.*Smiley Sans/],
      ['Noto Serif SC', /Google 字体.*Noto Serif SC/],
      ['Pinyon Script', /Google 字体.*Pinyon Script/],
    ] as const) {
      const lateFont = await compileOGraf({ ...design, props: { parts: family.split(' ') },
        code: 'const Demo=({item}) => <div style={{fontFamily:useCurrentFrame() ? item.props.parts.join(" ") : "Arial"}}>标题</div>' });
      assert.equal(lateFont.kind, 'native');
      const fontZip = await JSZip.loadAsync(lateFont.bytes);
      const fontError = await page.evaluate(async ({ source, tag }) => {
        const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
        const { default: Graphic } = await import(url);
        customElements.define(tag, Graphic);
        const el = new Graphic();
        document.body.append(el);
        await el.load({});
        try {
          await el.goToTime({ timestamp: 1001 });
          return '';
        } catch (error) {
          return String(error);
        } finally {
          await el.dispose();
          URL.revokeObjectURL(url);
        }
      }, { source: await fontZip.file('graphic.js')!.async('string'), tag: 'ae-font-' + family.toLowerCase().replaceAll(' ', '-') });
      assert.match(fontError, pattern);
    }
    console.log('OGraf offline Chromium seek OK');
  } finally { await browser.close(); }
} else console.log('SKIP offline browser check (set CC_BROWSER_EXECUTABLE)');
console.log('OGraf package, timebase, compatibility, rejection, cancellation OK');
