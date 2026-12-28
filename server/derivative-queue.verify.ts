// Cold-load derivative 500s. When a project with freshly imported media first
// renders, React mounts the preview hooks, tears them down (StrictMode remount /
// page reload) and remounts immediately. The teardown aborts the in-flight
// /api/waveform + /api/filmstrip fetch; the server aborts the ffmpeg build.
//
// Two independent defects turned that into "POST /api/waveform 500" on first visit
// (self-healing on refresh):
//   1. DerivativeQueue kept the aborted job registered while the killed child was
//      still exiting, so the remount's retry attached to a promise that was
//      already doomed to reject with AbortError — a live request got the
//      cancellation as its answer.
//   2. handleDerivativeError classified every non-spawn error as 500, including
//      that AbortError.
// Both are asserted below, along with the cache/error behaviour that must not change.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { mkdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

// The upload root comes from the runtime profile, resolved when media-dir loads.
process.env.OPENCHATCUT_DATA_DIR = mkdtempSync(join(tmpdir(), 'derivative-queue-verify-'));
process.env.OPENCHATCUT_DEV_PROFILE_ID = randomUUID(); // ignore any real MEDIA_DIR setting

const { ffmpegBin } = await import('../server/media-binaries.ts');
const { uploadDir } = await import('../server/media-dir.ts');
const { DerivativeQueue } = await import('../server/derivative-queue.ts');
const {
  handleDerivativeError, isDerivativeCancellation, mediaPreviewPlugin, previewCachePath,
} = await import('../server/plugins/media-preview.ts');

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function abortError(): Error {
  const error = new Error('derivative request cancelled');
  error.name = 'AbortError';
  return error;
}

// ── 1. The regression: a retry during teardown must not inherit AbortError ──
{
  const queue = new DerivativeQueue(1);
  let abortSeen = false;
  const first = queue.acquire('peaks-key', (signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      abortSeen = true;
      // ffmpeg dies a few ticks after SIGKILL — exactly the window a remount
      // retry arrives in.
      setTimeout(() => reject(abortError()), 15);
    });
  }));
  void first.promise.catch(() => {}); // the cancelled consumer is gone
  await tick();
  first.release();
  assert.equal(abortSeen, true, 'releasing the last consumer must abort the running build');

  const retry = queue.acquire('peaks-key', () => Promise.resolve('fresh build'));
  assert.equal(
    await retry.promise,
    'fresh build',
    'a request arriving while the cancelled child exits must rebuild, not receive its AbortError',
  );
  retry.release();
}

// ── 2. Unchanged: concurrent requests still share one completed build ──
{
  const queue = new DerivativeQueue(1);
  let runs = 0;
  const work = async () => { runs += 1; return 'v'; };
  const a = queue.acquire('shared-key', work);
  const b = queue.acquire('shared-key', work);
  assert.deepEqual(await Promise.all([a.promise, b.promise]), ['v', 'v']);
  assert.equal(runs, 1, 'concurrent consumers share one build');
  a.release();
  b.release();
}

// ── 3. AbortError is a retryable "not ready", never a 500 ──
interface FakeResponse { statusCode: number; body: string; destroyed: boolean; writableEnded: boolean }
function fakeResponse(): { res: ServerResponse; seen: FakeResponse; headers: Record<string, string> } {
  const headers: Record<string, string> = {};
  const seen: FakeResponse = { statusCode: 0, body: '', destroyed: false, writableEnded: false };
  const res = {
    get statusCode() { return seen.statusCode; },
    set statusCode(value: number) { seen.statusCode = value; },
    get destroyed() { return seen.destroyed; },
    get writableEnded() { return seen.writableEnded; },
    setHeader(name: string, value: string) { headers[name.toLowerCase()] = String(value); },
    end(chunk?: string) { seen.body = String(chunk ?? ''); seen.writableEnded = true; },
  };
  return { res: res as unknown as ServerResponse, seen, headers };
}

assert.equal(isDerivativeCancellation(abortError()), true);
assert.equal(isDerivativeCancellation(new Error('boo')), false);

{
  const { res, seen, headers } = fakeResponse();
  const logged: string[] = [];
  handleDerivativeError(res, (message) => logged.push(message), 'waveform', abortError());
  assert.equal(seen.statusCode, 503, 'a cancelled build must not answer 500');
  assert.equal(headers['retry-after'], '1');
  assert.deepEqual(JSON.parse(seen.body), { error: 'derivative not ready', retryable: true });
  assert.deepEqual(logged, [], 'a client cancellation is not a server error to log');
}

{
  const { res, seen } = fakeResponse();
  const logged: string[] = [];
  handleDerivativeError(res, (message) => logged.push(message), 'waveform', new Error('ffmpeg peaks exit 1: bad input'));
  assert.equal(seen.statusCode, 500, 'a real build failure still surfaces as an error');
  assert.deepEqual(logged, ['[waveform] ffmpeg peaks exit 1: bad input']);
}

{
  const { res, seen } = fakeResponse();
  handleDerivativeError(res, () => undefined, 'filmstrip', new Error('spawn ffmpeg ENOENT'));
  assert.equal(seen.statusCode, 503, 'a missing binary is "unavailable", not "internal error"');
}

{
  const { res, seen } = fakeResponse();
  seen.destroyed = true;
  handleDerivativeError(res, () => undefined, 'waveform', abortError());
  assert.equal(seen.statusCode, 0, 'nothing is written to a socket that is already gone');
}

// ── 4. Live routes: a completed build is cached and served; real errors still error ──
const uploads = uploadDir();
await mkdir(uploads, { recursive: true });
const tone = join(uploads, 'verify-tone.wav');
const garbage = join(uploads, 'verify-garbage.mp4');
await new Promise<void>((resolve, reject) => {
  const child = spawn(ffmpegBin(), ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.5', tone]);
  child.on('error', reject);
  child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}`))));
});
await writeFile(garbage, 'this is not media');

const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>();
const logged: string[] = [];
const fakeVite = {
  config: { logger: { error: (message: string) => logged.push(message) } },
  middlewares: { use: (path: string, handler: (req: IncomingMessage, res: ServerResponse) => void) => { routes.set(path, handler); } },
  httpServer: null,
};
const configure = mediaPreviewPlugin().configureServer;
if (typeof configure !== 'function') throw new Error('media-preview plugin must configure routes');
configure(fakeVite as never);
assert.deepEqual([...routes.keys()].sort(), [
  '/api/filmstrip', '/api/media-frame', '/api/media-poster', '/api/preview-proxy', '/api/preview-proxy-file', '/api/waveform',
]);

const server = createServer((req, res) => {
  const path = (req.url ?? '/').split('?', 1)[0]!;
  const handler = routes.get(path);
  if (!handler) { res.statusCode = 404; res.end(); return; }
  handler(req, res);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
if (!address || typeof address === 'string') throw new Error('no port');
const origin = `http://127.0.0.1:${address.port}`;
const waveform = (src: string) => fetch(`${origin}/api/waveform?src=${encodeURIComponent(src)}`);

try {
  // The cold still and the exact frame endpoint have distinct selection rules.
  // A 29.97 fps frame starts 1/30 ms after the 30 fps timeline's first tick.
  const ntsc = join(uploads, 'verify-ntsc.mp4');
  const fixture = spawn(ffmpegBin(), [
    '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=30000/1001',
    '-frames:v', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', ntsc,
  ]);
  assert.equal((await once(fixture, 'close'))[0], 0);
  const frame = async (time: number, hold = false, name = 'verify-ntsc.mp4') => {
    const url = new URL('/api/media-frame', origin);
    url.searchParams.set('src', '/media/uploads/' + name);
    url.searchParams.set('time', String(time));
    if (hold) url.searchParams.set('frameMode', 'hold');
    const response = await fetch(url, { headers: { Connection: 'close' } });
    assert.equal(response.status, 200);
    return Buffer.from(await response.arrayBuffer());
  };
  const frameZero = await frame(0);
  const frameOne = await frame(1001 / 30000);
  assert.ok(frameZero.length && frameOne.length && !frameZero.equals(frameOne));
  assert.ok((await frame(1 / 30)).equals(frameZero), 'exact request uses the preceding PTS');
  assert.ok((await frame(1 / 30, true)).equals(frameOne), 'hold matches WebCodecs at the fractional frame boundary');
  assert.ok((await frame(1 / 30)).equals(frameZero), 'hold cannot replace a strict cache entry');
  assert.ok((await frame(1001 / 30000 - 0.0011, true)).equals(frameZero), 'hold is bounded to 1ms');
  assert.ok((await frame(2 / 30, true)).equals(frameOne), 'hold retains the last frame through EOF');
  const variable = 'verify-variable.mp4';
  const vfr = spawn(ffmpegBin(), [
    '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=24',
    '-vf', "setpts='if(lt(N,2),N,N+29)'", '-fps_mode', 'vfr',
    '-frames:v', '4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(uploads, variable),
  ]);
  assert.equal((await once(vfr, 'close'))[0], 0);
  const cut = 31 / 24;
  const beforeGap = await frame(1 / 24, false, variable);
  const afterGap = await frame(cut, false, variable);
  assert.ok(!beforeGap.equals(afterGap));
  assert.ok((await frame(cut - 0.0005, true, variable)).equals(afterGap));
  assert.ok((await frame(cut - 0.0005, false, variable)).equals(beforeGap));
  assert.ok((await frame(cut - 0.0011, true, variable)).equals(beforeGap));

  const first = await waveform('/media/uploads/verify-tone.wav');
  assert.equal(first.status, 200);
  const firstBody = await first.text();

  // #282 versioned the waveform cache name; the verify must follow production.
  const cache = previewCachePath('verify-tone.wav', await stat(tone).then((s) => ({ size: s.size, mtimeMs: s.mtimeMs })), 'waveform-v2.peaks', 'json');
  assert.ok(await stat(cache).then((s) => s.isFile(), () => false), 'the completed build is cached');

  const second = await waveform('/media/uploads/verify-tone.wav');
  assert.equal(second.status, 200);
  assert.equal(await second.text(), firstBody, 'the cached build is served byte-identically');
  assert.deepEqual(JSON.parse(firstBody).peaksPerSecond, 100);
  assert.ok(JSON.parse(firstBody).peaks.length > 0, 'the tone produced peaks');

  const broken = await waveform('/media/uploads/verify-garbage.mp4');
  assert.equal(broken.status, 500, 'a real ffprobe failure is still an error');
  assert.match(String(((await broken.json()) as { error?: string }).error), /ffprobe/);

  const missing = await waveform('/media/uploads/no-such-file.mp4');
  assert.equal(missing.status, 404);

  // A relink can keep a path, size and timestamp. Only the source revision
  // distinguishes the new clip from the already cached probe, proxy and poster.
  const clip = join(uploads, 'verify-relink.avi');
  const relink = async (format: string, revision: string) => {
    const child = spawn(ffmpegBin(), [
      '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', format,
      '-threads', '1', '-c:v', 'rawvideo', '-pix_fmt', 'yuv420p', clip,
    ]);
    const [code] = await once(child, 'close');
    assert.equal(code, 0);
    await utimes(clip, 1_700_000_000, 1_700_000_000);
    const { size, mtimeMs } = await stat(clip);
    const params = new URLSearchParams({ src: '/media/uploads/verify-relink.avi', sourceRevision: revision });
    const response = await fetch(`${origin}/api/preview-proxy?${params}&force=1`);
    assert.equal(response.status, 200);
    const { source, proxy } = await response.json() as { source: { width: number }; proxy: { previewSrc: string } };
    const video = await fetch(origin + proxy.previewSrc);
    const poster = await fetch(`${origin}/api/media-poster?${params}`);
    assert.equal(video.status, 200);
    assert.equal(poster.status, 200);
    return {
      size, mtimeMs, width: source.width, url: proxy.previewSrc,
      video: await video.arrayBuffer(), poster: await poster.arrayBuffer(),
    };
  };
  const oldClip = await relink('color=red:s=64x32:r=4:d=1', 'source-v1-landscape');
  const replacement = await relink('color=blue:s=32x64:r=4:d=1', 'source-v1-portrait');
  assert.equal(oldClip.size, replacement.size);
  assert.equal(oldClip.mtimeMs, replacement.mtimeMs);
  assert.deepEqual([oldClip.width, replacement.width], [64, 32], 'relink must invalidate the probe');
  assert.notEqual(oldClip.url, replacement.url, 'relink must invalidate the immutable URL');
  assert.notDeepEqual(oldClip.video, replacement.video, 'relink must replace the preview');
  assert.notDeepEqual(oldClip.poster, replacement.poster, 'relink must replace the poster');
} finally {
  server.close();
  await rm(process.env.OPENCHATCUT_DATA_DIR!, { recursive: true, force: true });
}

console.log('derivative-queue checks passed (cancelled build stays retryable, completed build cached, real errors surface)');
