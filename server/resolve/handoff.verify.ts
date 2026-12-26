import { resolveFrameRate } from '../../shared/ograf.ts';
import { execFileSync } from 'node:child_process';
import { ffprobeBin } from '../media-binaries.ts';
import { writeCarrier } from './carrier.ts';
import { buildOGrafDesign } from '../../src/export/ograf/design.ts';
import { rememberHandoff, readIssuedHandoff } from './receipt.ts';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createExportDirectoryGrant } from '../export-destinations.ts';
import { assembleResolve, waitForResolveStartup } from '../../desktop/resolve/bridge.ts';
import { checkHandoffRequest, createHandoff } from './handoff.ts';
import { checkHandoff, materializeImport } from './handoff-files.ts';
import type { ResolveRequest } from '../../shared/resolve-handoff.ts';

const out = await mkdtemp(join(tmpdir(), 'ae-交接 27-'));
const item = {
  id: 'source', track: 'V1', kind: 'motion-graphic' as const, startFrame: 12, durationInFrames: 10,
  srcInFrame: 90, designDurationInFrames: 120, code: 'const Title=({item})=><div>{useCurrentFrame()}</div>', name: 'title',
};
const request: ResolveRequest = {
  grantId: createExportDirectoryGrant(out).grantId, title: '中文 & #试验',
  state: {
    items: [item, { ...item, id: 'copy', startFrame: 50, srcInFrame: 30 },
      { ...item, id: 'hidden', track: 'V2', startFrame: 110 }],
    fps: 30, width: 320, height: 180, selectedId: null, tracks: { V2: { hidden: true } },
  },
};
const options = { progress() {}, signal: new AbortController().signal };
// During the splash screen fuscript can hang or return no state, before the
// script server starts. Retry only read-only probes after a single launch.
let attempt = 0;
const connected = await waitForResolveStartup(async () => {
  if (++attempt === 1) throw new Error('script timeout');
  if (attempt === 2) return 'unavailable';
  if (attempt === 3) return 'offline';
  return 'ready';
}, options.signal, 0);
assert.equal(connected, 'ready');
assert.equal(attempt, 4);
let failedProbes = 0;
assert.equal(await waitForResolveStartup(async () => { failedProbes++; return 'offline'; }, options.signal, 0), 'unavailable');
assert.equal(failedProbes, 24);
for (const status of ['busy', 'unsupported', 'rendering'] as const) {
  let calls = 0;
  assert.equal(await waitForResolveStartup(async () => { calls++; return status; }, options.signal, 0), status);
  assert.equal(calls, 1);
}
const abortStartup = new AbortController();
await assert.rejects(waitForResolveStartup(async () => {
  abortStartup.abort();
  throw new Error('host not ready');
}, abortStartup.signal, 0), { name: 'AbortError' });
console.log('Resolve startup: delayed script server, busy protection and cancellation passed');
const { root, result } = await createHandoff(request, options);
assert.equal(result.native, 2);
assert.equal(result.designs, 1);
assert.match(result.folder, /^[ -~]+$/);
assert.ok(result.warnings.some(warning => warning.includes('ASCII')));
const manifest = await checkHandoff(root);
assert.equal(manifest.duration, 120);
assert.equal(manifest.title, request.title);
assert.deepEqual(manifest.clips.map(x => [x.start, x.sourceIn]), [[12, 90], [50, 30]]);
const again = await createHandoff(request, options);
assert.notEqual(again.root, root);
const moved = join(out, '副本 & #路径');
await cp(root, moved, { recursive: true });
await assert.rejects(readIssuedHandoff(out, moved), /并非本机/);
await rememberHandoff(out, manifest);
const restored = await checkHandoff(moved);
assert.deepEqual(await readIssuedHandoff(out, moved), restored);
const dest = join(moved, 'import');
await mkdir(dest);
await materializeImport(moved, dest, restored);
const xml = await readFile(join(dest, 'import.fcpxml'), 'utf8');
assert.match(xml, /file:\/\/.*%23.*support\/ae-carrier.mp4/);
assert.doesNotMatch(xml, /file:\.\//);
assert.match(xml, /start="90\/30s"/);
assert.match(await readFile(join(dest, restored.designs[0].key + '.comp'), 'utf8'), /副本 & #路径/);
const absent = { interpreter: 'invalid-test-interpreter', binary: 'invalid-test-binary', script: 'unavailable' };
await assert.rejects(assembleResolve(absent, moved, restored, options.signal, () => {
  assert.fail('Unicode OGraf paths must be rejected before calling Resolve');
}), { code: 'unsupported_ograf_path', message: /ASCII/ });
if (/^[ -~]+$/.test(tmpdir())) {
  const relocated = await mkdtemp(join(tmpdir(), 'ae-path-'));
  await cp(moved, relocated, { recursive: true });
  const issued = await readIssuedHandoff(out, relocated);
  const stop = new Error('stop before contacting Resolve');
  await assert.rejects(assembleResolve(absent, relocated, issued, options.signal, event => {
    assert.equal(event.phase, 'connect');
    throw stop;
  }), error => error === stop);
  const work = join(relocated, 'relocated');
  await mkdir(work);
  await materializeImport(relocated, work, issued);
  const comp = await readFile(join(work, issued.designs[0].key + '.comp'), 'utf8');
  assert.ok(comp.includes(relocated.replaceAll('\\', '/') + '/motion/'));
  assert.doesNotMatch(comp, /副本/);
}
await writeFile(join(moved, 'project.fcpxml'), 'modified');
await assert.rejects(materializeImport(moved, dest, restored), /校验失败/);
await assert.rejects(checkHandoff(moved), /校验失败/);
// A failed integrity check must stop before any attempt to contact the application.
await assert.rejects(assembleResolve(absent, moved, restored, options.signal, () => {}), /校验失败/);
await assert.rejects(checkHandoff(root, options.signal, { ...manifest, title: 'other' }), /清单已变化/);
await writeFile(join(moved, 'manifest.json'), JSON.stringify({ ...manifest, version: 9 }));
await assert.rejects(checkHandoff(moved), /版本/);
await assert.rejects(readIssuedHandoff(out, moved), /修改/);
await writeFile(join(moved, 'manifest.json'), JSON.stringify({ ...manifest, designs: [{ key: '../bad', duration: 10 }] }));
await assert.rejects(checkHandoff(moved), /无效|不一致/);
await assert.rejects(createHandoff({ ...request, grantId: 'unknown' }, options), /选择/);
await assert.rejects(createHandoff({ ...request, state: { ...request.state, items: [
  { ...item, kind: 'video', src: '/media/uploads/unavailable.mp4' },
] } }, { ...options, uploads: [out] }), /重新链接/);
await assert.rejects(createHandoff(request, { ...options, signal: AbortSignal.abort() }), { name: 'AbortError' });
console.log('OGraf handoff: grants, windows, reuse, relocation, cancellation and integrity passed');

const mixed = { ...request, fallback: true, state: { ...request.state, items: [
  item, { ...item, id: 'fade', fadeInFrames: 4, startFrame: 50 },
  { ...item, id: 'fade2', fadeInFrames: 4, srcInFrame: 28, startFrame: 70 },
] } };
const rendered: number[] = [];
const renderMov = async (_state: unknown, clip: { srcInFrame?: number }, path: string) => {
  rendered.push(clip.srcInFrame!);
  await writeFile(path, 'test-only MOV stub');
};
const hybrid = await createHandoff(mixed, { ...options, renderMov });
assert.deepEqual(rendered, [90, 28]);
assert.equal(hybrid.result.native, 1);
assert.equal(hybrid.result.rendered, 2);
const hybridXml = await readFile(join(hybrid.root, 'project.fcpxml'), 'utf8');
assert.equal(hybridXml.match(/file:\.\/fallback\/mg-v2-/g)?.length, 2);
assert.equal(hybridXml.match(/<asset-clip [^>]*start="0\/30s"/g)?.length, 2);
await assert.rejects(createHandoff({ ...mixed, fallback: false }, { ...options, renderMov }), /未启用/);
await assert.rejects(createHandoff(mixed, { ...options, renderMov: async () => { throw Error('unavailable'); } }), /fade.*fade2/);
await assert.rejects(createHandoff({ ...mixed, state: { ...mixed.state, items: [
  { ...item, code: 'const Demo=({item}) => <div>{window.location.href}</div>', fadeInFrames: 2 },
] } }, { ...options, renderMov }), /拒绝/);
const guarded = { ...mixed, state: { ...mixed.state, items: [
  { ...item, fadeInFrames: 2, code: 'const Demo=({item}) => <div>{item.props.labels[useCurrentFrame()]}</div>' },
] } };
assert.deepEqual((await checkHandoffRequest(guarded, options)).issueCodes, ['template_blocked']);
await assert.rejects(createHandoff(guarded, { ...options, renderMov }), /原生渲染保护/);
assert.equal(rendered.length, 2);
console.log('OGraf mixed fallback selection, source windows and failure isolation passed');

const source = join(out, 'linked.mp4');
await cp(join(root, 'support/ae-carrier.mp4'), source);
const video = { ...item, kind: 'video' as const, src: '/media/uploads/linked.mp4' };
const local = { ...options, uploads: [out] };
const valid = { ...request, state: { ...request.state, items: [video] } };
await cp('assets/media/speech-sample.mp3', join(out, 'audio.mp3'));
for (const badState of [
  { ...valid.state, items: [{ ...video, originalFilePath: 'C:/unverified.mp4' }] },
  { ...valid.state, assets: [{ ...video, originalFilePath: 'C:/unverified.mp4' }] },
  { ...valid.state, items: [{ ...video, volume: 0, src: '/media/uploads/audio.mp3' }] },
  { ...valid.state, items: [{ ...video, kind: 'audio' as const, track: 'A1' }] },
]) {
  const bad = { ...request, state: badState };
  const preflight = await checkHandoffRequest(bad, local);
  assert.equal(preflight.issues.length, 1, 'a missing original or stream must block preflight');
  await assert.rejects(createHandoff(bad, local), /重新链接/);
}
const voice = { id: 'voice', kind: 'audio' as const, src: '/media/uploads/audio.mp3', track: 'A1',
  name: 'voice', startFrame: 30, durationInFrames: 30 };
const deleted = { ...voice, id: 'empty', track: 'A2', startFrame: 0, durationInFrames: 1,
  transcript: [{ text: 'speech', start: 0, end: 1000 }], deletedWordIdx: [0],
  agentVoiceBounds: { src: voice.src, fps: 30, from: 0, to: 30, at: 0, stop: 0, empty: true } };
const sparse = { ...voice, startFrame: 0, durationInFrames: 90, silenceFrames: 6,
  transcript: [{ text: 'short', start: 0, end: 300 }] };
const beyond = { ...sparse, transcript: [{ text: 'outside', start: 24000, end: 26800 }] };
const intentional = { ...sparse, deletedWordIdx: [1], transcript: [
  { text: 'kept', start: 0, end: 300 }, { text: 'removed', start: 300, end: 3000 },
] };
for (const [clip, frames] of [[sparse, 90], [beyond, 90], [intentional, 9]] as const) {
  const audioState = { ...request.state, items: [clip], assets: [{ ...voice, id: 'master', durationInFrames: 90 }] };
  const pkg = await createHandoff({ ...request, state: audioState }, local);
  const xml = await readFile(join(pkg.root, 'project.fcpxml'), 'utf8');
  assert.deepEqual(pkg.manifest.media.map(m => [m.start, m.sourceIn, m.length]), [[0, 0, frames]]);
  assert.ok(xml.includes('offset="0/30s" duration="' + frames + '/30s" start="0/30s"'));
}
const edited = await createHandoff({ ...request, state: { ...request.state,
  items: [deleted, voice], tracks: { A2: { locked: true } } } }, local);
const editedXml = await readFile(join(edited.root, 'project.fcpxml'), 'utf8');
assert.equal(editedXml.match(/<asset-clip /g)?.length, 1);
assert.deepEqual(edited.manifest.media.map(({ id }) => id), ['voice']);
assert.deepEqual(edited.manifest.tracks.map(({ id }) => id), ['A1']);
const quiet = { ...voice, keyframes: { volume: [{ frame: 0, value: 0 }, { frame: 15, value: 0 }] } };
const muted = await createHandoff({ ...request, state: { ...request.state, items: [quiet] } }, local);
assert.equal(muted.manifest.media[0].enabled, false);
assert.match(await readFile(join(muted.root, 'project.fcpxml'), 'utf8'), /srcEnable="audio" enabled="0"/);
const speed = await createHandoff({ ...valid, state: { ...valid.state,
  items: [{ ...video, srcInFrame: 0, durationInFrames: 30, playbackRate: 2 }] } }, local);
assert.equal(speed.manifest.media[0].sourceOut, 60);
assert.equal(speed.manifest.media[0].playbackRate, 2);
assert.match(await readFile(join(speed.root, 'project.fcpxml'), 'utf8'), /<timeMap>/);
const linked = await createHandoff(valid, local);
const short = await createHandoff({ ...request, state: { ...request.state, fps: 30000 / 1001, items: [item] } }, options);
assert.equal(short.manifest.duration, 30);
assert.equal(resolveFrameRate(30000 / 1001), '29.97');
assert.equal(resolveFrameRate(23.98), '23.976');
assert.equal(resolveFrameRate(60000 / 1001), '59.94');
assert.equal(resolveFrameRate(27), undefined);
await assert.rejects(checkHandoffRequest({ ...request, state: { ...request.state, fps: 27 }, openInResolve: true }, options), /帧率/);
assert.equal(linked.manifest.media[0].kind, 'video');
assert.deepEqual(linked.manifest.media[0].source, { link: 0 });
assert.equal(hybrid.manifest.media.length, 2);
assert.deepEqual(hybrid.manifest.media[0].source, { fallback: hybrid.manifest.fallback[0].key });
assert.match(await readFile(join(short.root, 'project.fcpxml'), 'utf8'), /frameDuration="1001\/30000s"/);
assert.equal(linked.manifest.links.length, 1);
assert.doesNotMatch(await readFile(join(linked.root, 'project.fcpxml'), 'utf8'), /unverified/);
await writeFile(source, 'replaced after export');
await assert.rejects(assembleResolve(absent, linked.root, linked.manifest, options.signal, () => {}), /原片已移走/);
const controller = new AbortController();
await assert.rejects(createHandoff({ ...mixed, title: 'interrupted' }, {
  signal: controller.signal, progress() {},
  renderMov: async () => { controller.abort(); throw controller.signal.reason; },
}), { name: 'AbortError' });
const interrupted = (await readdir(out)).find(name => name.startsWith('interrupted-Resolve-'))!;
const report = JSON.parse(await readFile(join(out, interrupted, 'report.json'), 'utf8'));
assert.equal(report.cancelled, true);
assert.equal(report.ready, false);
await assert.rejects(checkHandoff(join(out, interrupted)), /尚未完整/);
console.log('OGraf changed source, pre-launch integrity and in-progress cancellation passed');

for (const [fps, frames] of [[30, 241], [30000 / 1001, 481], [24000 / 1001, 480]]) {
  const design = buildOGrafDesign({ ...item, designDurationInFrames: frames }, { ...request.state, fps });
  const video = join(out, 'carrier-' + frames + '.mp4');
  await writeCarrier(video, design, frames, options.signal);
  const info = JSON.parse(execFileSync(ffprobeBin(), [
    '-v', 'error', '-of', 'json', '-show_entries', 'stream=time_base:packet=pts,dts,duration,flags', video,
  ], { encoding: 'utf8' }));
  const [num, den] = info.streams[0].time_base.split('/').map(Number);
  assert.equal(info.packets.length, frames);
  for (let i = 0; i < frames; i++) {
    const packet = info.packets[i];
    assert.equal(packet.pts, packet.dts);
    assert.equal(packet.pts * num * design.rate.numerator, i * den * design.rate.denominator);
    assert.equal(packet.duration * num * design.rate.numerator, den * design.rate.denominator);
    if (i % 240 === 0) assert.match(packet.flags, /^K/);
  }
}
console.log('OGraf carrier GOP boundaries, fractional timebases and final frames passed');
