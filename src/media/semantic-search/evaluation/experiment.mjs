// Local files only. Never import the store or media services before isolating the process.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { childDir, comparePolicy, implementation, verifyRoot } from './integrity.mjs';
import { DEFAULT_SAMPLING_CONFIG } from '../samplingConfig.ts';
import { reviewDigest } from './review-version.mjs';
import { readFileSync, writeFileSync, mkdirSync, realpathSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { isolateVerifyHome } from '../../../../shared/verify-home.ts';
import { modelPackDefinition } from '../../../../shared/model-packs/catalog.ts';
import {
  SEMANTIC_INFERENCE_CONTRACT,
  SEMANTIC_LARGE_CANDIDATE,
} from '../../../../shared/vector-inference-contract.ts';

export const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
export const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
export const save = (file, value) => writeFileSync(file, JSON.stringify(value), { flag: 'wx', flush: true });
export const version = '8016a0dd9afd61022df61a65d88ccd686dfbd8590f8fefa514339a25f6674cd7';
export const contractFor = (g) => ('AB'.includes(g) ? SEMANTIC_INFERENCE_CONTRACT : SEMANTIC_LARGE_CANDIDATE);

export function openRun(output, attempt, create = false) {
  assert(/^run[0-9]+$/.test(attempt), 'Explicit run number required');
  const marker = read(join(output, 'environment.json'));
  const root = verifyRoot(output, marker.input);
  assert.equal(marker.root, root);
  assert.equal(marker.version, version);
  assert.equal(
    sha(join(root, 'window-review.json')),
    reviewDigest,
    'Interval review changed since registration',
  );
  for (const split of ['calibration', 'acceptance']) {
    assert.equal(sha(join(root, split + '-project.json')), marker.projects[split]);
  }
  return childDir(root, attempt, create);
}
export function groupPolicy(g, meta) {
  return {
    model: meta.contract,
    config: meta.config,
    backend: meta.backend,
    hw: meta.hw,
    ffmpeg: meta.ffmpeg,
    ffprobe: meta.ffprobe,
    weights: meta.weights,
    browser: meta.browser,
    group: g,
    fps: meta.fps,
    implementation: meta.implementation,
  };
}
export function captureIdentity(normalizeSource = false) {
  return {
    node: process.version,
    source: implementation([
      './build-index.mjs',
      './experiment.mjs',
      './integrity.mjs',
      './measure.mjs',
      './attempt.mjs',
      './review-version.mjs',
      './prepare.mjs',
      './trace.mjs',
      '../../../../shared/model-packs/catalog.ts',
      '../../../../server/media-binaries.ts',
      '../../../../server/media-acceleration.ts',
      '../../../scene-detection/detect.ts',
      '../mediaFrames.ts',
      '../samplingConfig.ts',
      '../segmentQuery.ts',
      '../vectorSearch.ts',
      '../../../../shared/vector-inference-contract.ts',
      '../../../../desktop/native-semantic-worker.ts',
      '../../../../server/plugins/scene-detection.ts',
      '../../../../server/storage/semantic-vectors.ts',
      '../../../../package-lock.json',
    ], normalizeSource),
  };
}
export function scoringIdentity() {
  return implementation([
    './analyze.mjs',
    './coverage.mjs',
    './trace.mjs',
    './input.mjs',
    './segments.mjs',
    './report.mjs',
  ]);
}
export function validateIndex(g, meta, lock) {
  assert.equal(meta.group, g);
  assert.equal(meta.fps, 30);
  assert.equal(meta.backend, 'directml');
  assert.match(meta.ffprobe, /^[a-f0-9]{64}$/);
  comparePolicy(modelDigests(g), meta.weights);
  comparePolicy(contractFor(g), meta.contract);
  comparePolicy({ ...DEFAULT_SAMPLING_CONFIG, enhanced: 'BD'.includes(g) }, meta.config);
  comparePolicy(captureIdentity(), meta.implementation);
  if (lock) comparePolicy(lock.policies[g], groupPolicy(g, meta));
}
export function readLock(root) {
  const calibrationDir = childDir(root, 'calibration-report');
  const lock = read(join(calibrationDir, 'lock.json'));
  const file = join(calibrationDir, 'summary.json');
  assert.equal(sha(file), lock.calibrationHash);
  const calibration = read(file);
  assert.equal(calibration.version, version);
  assert.equal(calibration.split, 'calibration');
  assert.equal(lock.version, version);
  assert.equal(lock.reviewHash, reviewDigest);
  assert.equal(calibration.reviewHash, reviewDigest);
  assert.deepEqual(lock.thresholds, calibration.thresholds);
  assert.equal(lock.chosen, calibration.chosen);
  assert.equal(lock.attempt, root.split(/[\\/]/).at(-1));
  assert.equal(lock.scoring, scoringIdentity(), 'Scoring implementation changed');
  for (const g of 'ABCD') {
    const index = read(join(childDir(root, 'calibration-' + g), 'index.json'));
    assert.equal(index.split, 'calibration');
    validateIndex(g, index, lock);
    comparePolicy(calibration.observations[g].policy, lock.policies[g]);
  }
  return lock;
}

export function dataset(input, output, split) {
  assert(['calibration', 'acceptance'].includes(split));
  const root = realpathSync(output);
  const manifest = join(input, 'rc01/manifest.json');
  assert.equal(sha(manifest), version);
  const name = split + '.private.json';
  const file = join(dirname(manifest), name);
  assert.equal(sha(file), read(manifest).files[name]);
  const data = read(file);
  assert.equal(data.split, split);
  // Do not expose labels, condition lists, negative status or categories to retrieval.
  const media = join(dirname(realpathSync(input)), 'media');
  const assets = data.assets.map(({ assetId: id, sourceRevision, width, height, durationMs, fps, frames }) => ({
    id,
    sourceRevision,
    kind: 'video',
    src: join(media, id + '.mp4'),
    width,
    height,
    durationInFrames: Math.round((durationMs * 30) / 1000),
    durationMs,
    sourceFps: fps,
    frames,
  }));
  const queries = data.queries.map(({ id, text }) => ({ id, text }));
  return { root, split, assets, queries, fps: 30 };
}

export function isolate(home) {
  mkdirSync(home); // only fresh, explicitly assigned profiles
  isolateVerifyHome(home);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('OPENCHATCUT_DEV_PROFILE_')) delete process.env[key];
  }
  delete process.env.OPENCHATCUT_SQLITE_STORE;
  delete process.env.OPENCHATCUT_SETTINGS_FILE;
  process.env.OPENCHATCUT_DATA_DIR = resolve(home, 'data');
}

export function modelDigests(group) {
  const contract = contractFor(group);
  const pack = modelPackDefinition(
    contract === SEMANTIC_INFERENCE_CONTRACT ? 'visual-semantics-lite' : 'visual-semantics-large',
  );
  assert.equal(pack.revision, contract.revision);
  assert.equal(pack.modelId, contract.modelId);
  return pack.files.map(({ path, sha256 }) => ({ path, sha256 }));
}

export function verifyModel(cache, group) {
  const contract = contractFor(group);
  for (const file of modelDigests(group))
    assert.equal(sha(join(cache, contract.modelId, file.path)), file.sha256);
  return contract;
}

// The desktop worker expects one Electron message port. Run its unchanged handlers
// serially inside a dedicated Node process, without a window, server or network.
export async function nativeEncoder(cacheDir, contract) {
  let deliver, pending;
  assert(!process.parentPort);
  process.parentPort = {
    on(event, fn) {
      assert.equal(event, 'message');
      deliver = fn;
    },
    postMessage(message) {
      if (message.type === 'progress') return;
      const task = pending;
      pending = null;
      if (message.type === 'error') return task.reject(new Error(message.message));
      const { requestId, backend, result } = message.response;
      if (requestId !== task.id || backend !== 'directml')
        return task.reject(new Error('Unexpected response or CPU fallback'));
      task.resolve(result.vector);
    },
  };
  await import('../../../../desktop/native-semantic-worker.ts');
  deliver({
    data: {
      type: 'initialize',
      config: {
        contractId: contract.id,
        origin: 'http://127.0.0.1',
        cacheDir,
        platform: process.platform,
        preferredBackend: 'directml',
      },
    },
  });
  return (request) =>
    new Promise((resolve, reject) => {
      assert(!pending);
      const id = randomUUID();
      pending = { resolve, reject, id };
      deliver({ data: { requestId: id, contractId: contract.id, ...request } });
    });
}
