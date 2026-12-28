import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createExportDirectoryGrant } from '../export-destinations.ts';
import { ffmpegBin } from '../media-binaries.ts';
import { checkTiming } from './delivery-check.ts';
import { deliver } from './delivery.ts';
import { browserPath, planOverlay } from './delivery-overlay.ts';
import { createHandoff } from './handoff.ts';
import { checkHandoff, materializeImport } from './handoff-files.ts';
import { sourceRanges } from './direct.ts';
import { rememberHandoff } from './receipt.ts';


const spec = { width: 1920, height: 1080, duration: 3, fps: 30, media: [] };
checkTiming('0.066667,0.033333\n0,0.033333\n0.033333,0.033333', spec);
assert.throws(() => checkTiming('0,0.033333\n0,0.033333\n0.066667,0.033333', spec), /时间戳/);
assert.throws(() => checkTiming('0,0.033333', spec), /帧数/);
checkTiming('0,0.021333\n0.021333,0.021333\n0.042667,0.021333\n0.064,0.021333\n0.085333,0.021333', spec, 48000);
checkTiming('-0.021333,0.021333,\n\n0,0.021333\n0.021333,0.021333\n0.042667,0.021333\n0.064,0.021333\n0.085333,0.021333', spec, 48000);
// A correct total duration can conceal missing samples, including at EOF.
assert.throws(() => checkTiming('0,0.554667', { ...spec, duration: 17 }, 48000), /AAC/);
assert.throws(() => checkTiming('0,0.021333\n0.064,0.021333', spec, 48000), /AAC/);
assert.throws(() => checkTiming('0,0.021333', spec, 48000), /时长/);
console.log('Resolve delivery cadence and AAC continuity passed');

const profile = await mkdtemp(join(tmpdir(), 'ae-32-'));
const base = join(profile, '底片.mp4');
const output = join(profile, '成片.mp4');
const options = { progress() {}, signal: new AbortController().signal };
const { root, manifest } = await createHandoff({
  grantId: createExportDirectoryGrant(profile).grantId, title: 'delivery',
  state: { width: 320, height: 180, fps: 30, tracks: {}, selectedId: null, items: [{
    id: 'one', track: 'V1', kind: 'motion-graphic', name: 'title', startFrame: 4, durationInFrames: 12,
    designDurationInFrames: 100, srcInFrame: 50,
    code: 'const Title=()=> <AbsoluteFill style={{backgroundColor:useCurrentFrame()<56?"red":"blue"}}/>',
  }] },
}, options);
const clip = manifest.clips[0];
const sparse = sourceRanges([
  { ...clip, sourceIn: 8000, length: 5 }, { ...clip, sourceIn: 300, length: 30 },
  { ...clip, sourceIn: 310, length: 5 }, { ...clip, sourceIn: 329, length: 10 },
  { ...clip, sourceIn: 300, length: 5, key: 'other' },
]);
assert.deepEqual(sparse.map(run => [run.design, run.offset, run.end, run.clips.length]), [
  [clip.key, 300, 339, 3], [clip.key, 8000, 8005, 1], ['other', 300, 305, 1],
]);
assert.throws(() => planOverlay({ ...manifest, clips: [clip, clip] }), /同时叠加/);
assert.throws(() => planOverlay({ ...manifest, media: [{
  id: 'upper', name: 'upper', track: clip.lane + 1, kind: 'video', enabled: true, start: 6, length: 5,
  source: { link: 0 }, playbackRate: 1, sourceIn: 0, sourceOut: 5,
}] }), /层级/);
const input = { root, profile, base, output, concurrency: 2 };
await assert.rejects(deliver(input), /并非本机/);
await rememberHandoff(profile, manifest);
await assert.rejects(deliver({ ...input, signal: AbortSignal.abort() }), { name: 'AbortError' });
if (browserPath()) {
  const ff = (...args: string[]) => execFileSync(ffmpegBin(), ['-v', 'error', '-nostdin', ...args], { windowsHide: true });
  ff('-f', 'lavfi', '-i', 'color=green:size=320x180:rate=30', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
    '-t', String(manifest.duration / 30), '-c:v', 'libx264', '-color_range', 'tv', '-colorspace', 'bt709',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-c:a', 'aac', '-n', base);
  const controller = new AbortController();
  const stopped = join(profile, 'cancelled.mp4');
  await assert.rejects(deliver({ ...input, output: stopped, signal: controller.signal,
    progress() { controller.abort(); },
  }), { name: 'AbortError' });
  await assert.rejects(stat(stopped), { code: 'ENOENT' });
  const done = await deliver(input);
  assert.equal(done.animations, 1);
  assert.equal(done.audio, true);
  const colors = ff('-i', output, '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-');
  for (let i = 0; i < 16; i++) {
    const channels = [...colors.subarray(3 * i, 3 * i + 3)];
    assert.equal(channels.indexOf(Math.max(...channels)), i < 4 ? 1 : i < 10 ? 0 : 2, 'wrong frame ' + i);
  }
  const sound = (file: string) => ff('-i', file, '-map', '0:a:0', '-c', 'copy', '-f', 'hash', '-').toString();
  assert.equal(sound(base), sound(output));
  await assert.rejects(deliver(input), /未占用/);
  console.log('OGraf delivery: transparent gap, trimmed frames, audio copy and no overwrite passed');
}
const file = join(root, 'motion', clip.key + '.ograf');
await writeFile(file, (await readFile(file)).subarray(0, 25));
await assert.rejects(deliver({ ...input, output: join(profile, 'other.mp4') }), /校验失败/);

// A direct edit must contain ordinary alpha video clips. No Fusion loader
// should be invoked, even on the first frame after opening the project.
if (browserPath()) {
  const graphic = {
    id: 'first', name: 'title', kind: 'motion-graphic' as const, track: 'V1', startFrame: 0,
    durationInFrames: 4, designDurationInFrames: 100, srcInFrame: 50,
    code: 'const Title=()=> <AbsoluteFill style={{backgroundColor:useCurrentFrame()<54?"#ff000080":"blue"}}/>',
  };
  const direct = {
    grantId: createExportDirectoryGrant(profile).grantId, title: '达芬奇直出', direct: true,
    state: { width: 320, height: 180, fps: 30, tracks: {}, selectedId: null, items: [
      { ...graphic, id: 'later', startFrame: 20, srcInFrame: 54 },
      graphic, { ...graphic, id: 'duplicate', startFrame: 10 },
    ] },
  };
  const prepared = await createHandoff(direct, options);
  assert.equal(prepared.manifest.clips.length, 0, 'direct handoff still requires OGrafLoader');
  assert.equal(prepared.manifest.media.length, 3);
  assert.deepEqual(prepared.manifest.media.map(m => [m.start, m.sourceIn, m.length]), [[20, 4, 4], [0, 0, 4], [10, 0, 4]]);
  assert.equal(prepared.result.rendered, 3);
  const xml = await readFile(join(prepared.root, 'project.fcpxml'), 'utf8');
  assert.equal(xml.match(/<asset-clip /g)?.length, 3);
  assert.doesNotMatch(xml, /ae-carrier|\.comp/);
  const sources = Object.keys(prepared.manifest.files).filter(f => f.endsWith('.mov'));
  assert.equal(sources.length, 1);
  const pixels = execFileSync(ffmpegBin(), ['-v', 'error', '-i', join(prepared.root, sources[0]),
    '-vf', 'format=rgba,crop=1:1:160:90', '-pix_fmt', 'rgba', '-f', 'rawvideo', '-'], { windowsHide: true });
  assert.equal(pixels.length, 8 * 4);
  for (let i = 0; i < 8; i++) {
    const [red, , blue, alpha] = pixels.subarray(4 * i, 4 * i + 4);
    assert(i < 4 ? red > 240 && Math.abs(alpha - 128) < 4 : blue > 240 && alpha > 250, 'wrong RGBA at ' + i);
  }
  await rememberHandoff(profile, prepared.manifest);
  const moved = join(profile, '迁移 # & 直出');
  await cp(prepared.root, moved, { recursive: true });
  const restored = await checkHandoff(moved, undefined, prepared.manifest);
  const imported = join(moved, 'import');
  await mkdir(imported);
  await materializeImport(moved, imported, restored);
  const absolute = await readFile(join(imported, 'import.fcpxml'), 'utf8');
  assert.match(absolute, /file:\/\/.*%23.*direct\/d1-/);
  assert.doesNotMatch(absolute, /file:\.\//);
  assert.deepEqual(await readdir(imported), ['import.fcpxml']);
  await assert.rejects(deliver({ ...input, root: moved, output: join(profile, 'invalid.mp4') }), /没有需要合成/);
  await writeFile(join(moved, sources[0]), 'broken');
  await assert.rejects(checkHandoff(moved, undefined, restored), /资源校验失败/);
  const stopped = new AbortController();
  await assert.rejects(createHandoff({ ...direct, title: 'cancel-direct' }, {
    signal: stopped.signal,
    progress(event) { if (event.phase === 'prepare' && event.done > 0) stopped.abort(); },
  }), { name: 'AbortError' });
  const cancelled = (await readdir(profile)).find(folder => folder.startsWith('cancel-direct-Resolve-'))!;
  assert.equal(JSON.parse(await readFile(join(profile, cancelled, 'report.json'), 'utf8')).cancelled, true);
  await assert.rejects(checkHandoff(join(profile, cancelled)), /尚未完整/);
  const fractional = await createHandoff({
    ...direct, state: { ...direct.state, fps: 30000 / 1001, items: [
      graphic, { ...graphic, id: 'other', track: 'V2', startFrame: 2, srcInFrame: 53 },
      { ...graphic, id: 'sparse', startFrame: 30, srcInFrame: 90 },
    ] },
  }, options);
  assert.equal(fractional.manifest.media.length, 3);
  assert.deepEqual(fractional.manifest.media.map(m => m.sourceIn), [0, 3, 0]);
  assert.equal(Object.keys(fractional.manifest.files).filter(f => f.endsWith('.mov')).length, 2);
  assert.match(await readFile(join(fractional.root, 'project.fcpxml'), 'utf8'), /frameDuration="1001\/30000s"/);
  console.log('Resolve direct edit: independent cuts, shared media, alpha and source windows passed');
}
