import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import { createDirectoryScanner } from '../../src/media/importScan.ts';
import { normalizeUploadedVideo } from '../../src/media/upload.ts';
import { inspectReference } from '../../src/media/importInspection.ts';
import { seedKeystore } from '../keystore.ts';
import { importLocalMedia } from '../local-media-import.ts';
import { ffmpegBin } from '../media-binaries.ts';
import { resolveUploadFile, uploadDir } from '../media-dir.ts';
import { normalizeMediaPlugin } from './normalize-media.ts';

const dir = await mkdtemp(join(tmpdir(), 'agentediting-concurrency-'));
const uploads = join(dir, 'uploads');
seedKeystore({ MEDIA_DIR: uploads });
assert.equal(uploadDir(), uploads, 'run in a standalone test process');
await mkdir(uploads);
const source = join(dir, 'sample.mp4');
const generated = spawnSync(ffmpegBin(), [
  '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=30',
  '-t', '0.2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', source,
], { encoding: 'utf8' });
assert.equal(generated.status, 0, generated.stderr);
const video = await readFile(source);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const fixtures = await Promise.all(Array.from({ length: 512 }, async (_, index) => {
  const name = index + (index < 256 ? '.mp4' : '.png');
  const path = join(dir, name);
  const bytes = Buffer.concat([index < 256 ? video : png, Buffer.alloc(1024 * 32 + index)]);
  await writeFile(path, bytes);
  return { name, path, hash: createHash('sha256').update(bytes).digest('hex') };
}));

let reads = 0, peak = 0;
const ordered: string[] = [];
const scanner = createDirectoryScanner({
  concurrency: () => 128, enabled: () => true, distinctRoot: n => n,
  problems: [], status() {}, onScanning() {}, onSkip() {}, add: file => ordered.push(file.name),
});
await scanner.scan([], fixtures.map(({ name, path }) => ({
  name, kind: 'file', async getFile() {
    peak = Math.max(peak, ++reads);
    try { return new File([await readFile(path)], name); }
    finally { reads--; }
  },
} as FileSystemFileHandle)));
assert.equal(peak, 128);
assert.deepEqual(ordered, fixtures.map(f => f.name));

const start = performance.now();
const registered = await Promise.all(fixtures.map(async ({ name, path, hash }) => {
  const media = await importLocalMedia(path, name);
  assert.equal(media.contentHash, hash);
  assert.equal(resolveUploadFile(media.storedName), path);
  return media.src;
}));
console.log({ peak, registered: registered.length, registrationMs: performance.now() - start });
const server = await createServer({
  configFile: false, envDir: dir, logLevel: 'silent', plugins: [normalizeMediaPlugin()],
  server: { host: '127.0.0.1', port: 0 },
});
const original = globalThis.fetch;
try {
  await server.listen();
  const address = server.httpServer?.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  let requests = 0;
  globalThis.fetch = (url, init) => {
    requests++;
    return original(origin + url, init);
  };
  const started = performance.now();
  const inspected = await Promise.all(registered.slice(0, 256).map(inspectReference));
  assert.equal(requests, 1);
  inspected.forEach((result, i) => {
    assert.equal(result?.path, registered[i]);
    assert.equal(result?.width, 320);
    assert.equal(result?.height, 180);
  });
  console.log({ requests, inspected: inspected.length, inspectionMs: performance.now() - started });
  const mov = join(dir, 'pcm.mov');
  const converted = spawnSync(ffmpegBin(), [
    '-nostdin', '-loglevel', 'error', '-i', source, '-f', 'lavfi', '-i', 'sine=frequency=1000',
    '-t', '0.2', '-c:v', 'copy', '-c:a', 'pcm_s16le', mov,
  ], { encoding: 'utf8' });
  assert.equal(converted.status, 0, converted.stderr);
  const before = await readFile(mov);
  const reference = await importLocalMedia(mov, 'pcm.mov');
  const plan = await inspectReference(reference.src);
  assert.ok(plan?.required);
  const ready = await normalizeUploadedVideo(reference.src, undefined, plan);
  assert.equal(requests, 3, 'one batch inspection and one execution for a derivative');
  assert.equal(ready.src, plan.path);
  assert.notEqual(ready.src, reference.src);
  assert.deepEqual(await readFile(mov), before);
  const mixed = await Promise.allSettled([inspectReference(registered[0]), inspectReference('/media/uploads/../bad.mp4')]);
  assert.deepEqual(mixed.map(r => r.status), ['fulfilled', 'rejected']);
  const excess = await original(origin + '/api/normalize-media', {
    method: 'POST', headers: { 'x-import-batch': '1', 'content-type': 'application/json' },
    body: JSON.stringify(registered.slice(0, 257)),
  });
  assert.equal(excess.status, 400);
  for (const { path, hash } of fixtures) {
    assert.equal(createHash('sha256').update(await readFile(path)).digest('hex'), hash);
  }
  console.log('Verified source integrity and error isolation', dir);
} finally {
  globalThis.fetch = original;
  await server.close();
}
