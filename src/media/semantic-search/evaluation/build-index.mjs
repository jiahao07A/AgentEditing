// Run once per split and group. Refuse existing directories or alternate stores.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { observedPoint } from './integrity.mjs';
import { frameExceptions } from './trace.mjs';
import { segmentWindow } from '../segmentQuery.ts';
import { mkdirSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { DEFAULT_SAMPLING_CONFIG, samplingKey } from '../samplingConfig.ts';
import { LARGE_SCOPE_PREFIX } from '../../../../shared/vector-inference-contract.ts';
import {
  openRun,
  captureIdentity,
  validateIndex,
  modelDigests,
  isolate,
  nativeEncoder,
  read,
  readLock,
  save,
  sha,
  verifyModel,
  version,
} from './experiment.mjs';

const [output, split, group, attempt = 'run1', preset] = process.argv.slice(2);
// #16 only changes the sampling preset. Keep the browser, scan, encoder,
// PTS observation, SQLite writer and readback identical to the #9 path.
const density = preset ? await import('./density/contract.mjs') : null;
const root = density ? density.workspace(output, split, preset) : openRun(output, attempt, true);
if (density) assert(group === 'B' && attempt === 'run3');
assert(['calibration', 'acceptance'].includes(split) && /^[A-D]$/.test(group) && /^run\d+$/.test(attempt));
const projectFile = join(output, split + '-project.json');
const project = read(projectFile);
assert(project.version === version && project.split === split && project.assets.length === 60);
const lock = !density && split === 'acceptance' ? readLock(root) : null;
const marker = read(join(output, 'environment.json'));
const timingFile = join(marker.input, '../timing.private.json');
assert.equal(sha(timingFile), marker.timingHash);
const timing = new Map(read(timingFile).map((t) => [t.assetId, t]));
const dir = join(root, [split, preset ?? group].join('-'));
mkdirSync(dir);
const home = join(dir, 'home');
const browserEnv = { ...process.env };
isolate(home);
const cache = join(output, 'models');
const contract = verifyModel(cache, group);
const config = density ? density.settings(preset) : { ...DEFAULT_SAMPLING_CONFIG, enhanced: 'BD'.includes(group) };
const scopeId = ('CD'.includes(group) ? LARGE_SCOPE_PREFIX : '') + 'trial-' + split;
const store = await import('../../../../server/storage/sqlite-store.ts');
assert.equal(store.storePath(), join(home, 'data', 'project-store-v1.sqlite3'));
const db = await import('../../../../server/storage/semantic-vectors.ts');
const { detectScenesInFile } = await import('../../../../server/plugins/scene-detection.ts');
const { ffmpegBin, ffprobeBin } = await import('../../../../server/media-binaries.ts');
const { resolveHwDecodeArgs } = await import('../../../../server/media-acceleration.ts');
const hw = await resolveHwDecodeArgs(ffmpegBin());
await store.initializeSqliteProjectStore();
assert(db.semanticVectorsAvailable());
const sizes = new DatabaseSync(store.storePath(), { readOnly: true });
function bytes() {
  const value = (k) => Number(sizes.prepare('PRAGMA ' + k).get()[k]);
  return value('page_count') * value('page_size');
}
const bundle = await build({
  entryPoints: ['src/media/semantic-search/mediaFrames.ts'],
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'iife',
  globalName: 'sampler',
});
// Edge resolves its installation through the Windows profile. Playwright still
// gives it a fresh temporary user-data directory, separate from the app store.
const browser = await chromium.launch({ channel: 'msedge', headless: true, env: browserEnv });
const now = () => performance.now();
try {
  const policy = {
    group,
    contract,
    config,
    hw,
    ffmpeg: sha(ffmpegBin()),
    ffprobe: sha(ffprobeBin()),
    weights: modelDigests(group),
    backend: 'directml',
    fps: project.fps,
    browser: browser.version(),
    implementation: density ? density.sourceIdentity() : captureIdentity(),
  };
  if (density) density.verifyPolicy(output, split, preset, policy);
  else validateIndex(group, policy, lock);
  const page = await browser.newPage({ offline: true });
  await page.setContent('<input type="file">');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const video = page.locator('input');
  const encoder = await nativeEncoder(cache, contract);
  for (const a of project.assets) assert.equal(sha(a.src), a.sourceRevision);
  const timings = { scan: 0, sampling: 0, embedding: 0, writing: 0 };
  const shots = [],
    generations = {};
  const startBytes = bytes();
  const start = now();
  await encoder({ action: 'load' });
  const loadMs = now() - start;
  const proofStart = now();
  const adapter = density ? density.deviceProof() : undefined;
  const proofMs = density ? now()-proofStart : 0;
  for (const a of project.assets) {
    const before = now();
    const scan =
      config.enhanced || a.durationMs >= 1000 * config.longVideoSeconds
        ? await detectScenesInFile(a.src, { minSceneMs: config.enhanced ? 100 : 250, maxScenes: 500 })
        : null;
    const cuts = scan?.scenes.map((x) => x.timeMs / 1000) ?? null;
    const scanned = now();
    await video.setInputFiles(a.src);
    const { frames, planned, observed } = await page.evaluate(
      async ({ config, cuts }) => {
        const src = URL.createObjectURL(document.querySelector('input').files[0]);
        let planned = 0;
        const observed = [];
        try {
          const result = await globalThis.sampler.sampleAssetFrames(
            { src, kind: 'video' },
            new AbortController().signal,
            config,
            (_stage, _done, total) => {
              planned = total;
            },
            async () => cuts,
            undefined,
            (video, frame, retained) => {
              // Synchronous with drawImage on the same paused video, before the next seek.
              const current = new VideoFrame(video);
              try {
                observed.push({ requested: frame.sampleTime, retained, timestampUs: current.timestamp });
              } finally {
                current.close();
              }
            },
          );
          return {
            planned,
            observed,
            frames: result.map(({ data, ...frame }) => {
              let raw = '';
              for (let i = 0; i < data.length; i += 8192)
                raw += String.fromCharCode(...data.subarray(i, i + 8192));
              return { ...frame, bytes: btoa(raw) };
            }),
          };
        } finally {
          URL.revokeObjectURL(src);
        }
      },
      { config, cuts },
    );
    assert(frames.length > 0 && planned >= frames.length);
    assert.equal(observed.length, planned);
    const points = observed.map((p) => ({ ...p, ...observedPoint(p.timestampUs, timing.get(a.id).pts) }));
    const kept = points.filter((p) => p.retained);
    assert.deepEqual(
      kept.map((p) => p.requested),
      frames.map((f) => f.sampleTime),
    );
    // Test the unmodified production window against the captured PTS before
    // paying for inference. The geometry is independent of semantic score.
    const raw = frames.map(({ sampleTime, sceneId, sceneStart, sceneEnd }, i) => {
      const hit = {
        assetId: a.id,
        sourceRevision: a.sourceRevision,
        sampleTime,
        sceneId,
        sceneStart,
        sceneEnd,
        observedMs: kept[i].actualMs,
      };
      return { hit, window: segmentWindow(hit, a.durationInFrames / project.fps, 0) };
    });
    const exceptions = frameExceptions({ raw, sampleMs: (hit) => hit.observedMs });
    if (exceptions.length) {
      save(join(dir, 'invalid-frames.json'), { group, split, points, exceptions });
      throw Error('Frame/window mismatch before encoding; original PTS preserved');
    }
    const sampled = now();
    const generation = group + '-' + a.id + '-n' + frames.length;
    const samples = [];
    for (const { bytes, width, height, ...point } of frames) {
      const data = new Uint8ClampedArray(Buffer.from(bytes, 'base64'));
      const vector = await encoder({ action: 'embed-image', frame: { width, height, data } });
      assert.equal(vector.length, contract.embeddingDimension);
      assert(point.sampleTime >= 0 && point.sampleTime < a.durationMs / 1000);
      samples.push({
        ...point,
        assetId: a.id,
        sourceRevision: a.sourceRevision,
        vector,
        generation,
        samplingKey: samplingKey(config),
      });
    }
    const encoded = now();
    assert.equal(db.upsertSemanticVectors(scopeId, a.id, samples, true).inserted, samples.length);
    generations[a.id] = generation;
    const end = now();
    timings.scan += scanned - before;
    timings.sampling += sampled - scanned;
    timings.embedding += encoded - sampled;
    timings.writing += end - encoded;
    shots.push({
      id: a.id,
      sourceRevision: a.sourceRevision,
      planned,
      cuts,
      scanFps: scan?.sampleFps,
      threshold: scan?.threshold,
      points,
      sourceFps: a.sourceFps,
      frames: a.frames,
    });
    if (shots.length % 10 === 0) console.log(group, shots.length, Math.round((end - start) / 1000) + 's');
  }
  assert(db.publishSemanticVectors(scopeId, generations).ok);
  const indexMs = now() - start - proofMs;
  const diskDeltaBytes = bytes() - startBytes;
  const assetIds = project.assets.map((a) => a.id);
  let after = 0;
  const records = [];
  do {
    const page = db.readVectorPage({ scopeId, assetIds, after });
    records.push(...page.records);
    after = page.next;
  } while (after !== null);
  for (const s of shots) {
    const stored = records.filter((r) => r.assetId === s.id);
    const kept = s.points.filter((p) => p.retained);
    assert.equal(stored.length, kept.length);
    stored.forEach((r, i) => {
      assert.equal(r.sourceRevision, s.sourceRevision);
      assert.equal(r.samplingKey, samplingKey(config));
      assert(Math.abs(r.sampleTime - kept[i].requested) < 0.00001);
      r.observedMs = kept[i].actualMs;
    });
  }
  const metadata = {
    version,
    split,
    group,
    scopeId,
    projectHash: sha(projectFile),
    ...policy,
    shots,
    indexMs,
    ...(density ? {adapter,proofMs} : {}),
    loadMs,
    timings,
    diskDeltaBytes,
    vectors: records.length,
    peakMemoryBytes: process.resourceUsage().maxRSS * 1024,
  };
  save(join(dir, 'vectors.json'), records);
  save(join(dir, 'index.json'), { ...metadata, vectorHash: sha(join(dir, 'vectors.json')) });
  console.log('PASS', group, records.length, indexMs, diskDeltaBytes, statSync(join(dir, 'vectors.json')).size);
} finally {
  sizes.close();
  await browser.close();
}
