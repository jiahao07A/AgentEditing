import assert from 'node:assert/strict';
import {
  DEFAULT_SAMPLING_CONFIG,
  normalizeSamplingConfig,
  readSamplingConfig,
  slotSamplingConfig, samplingKey, slotPolicy,
  writeSamplingConfig,
} from './samplingConfig';

assert.deepEqual(
  normalizeSamplingConfig(null),
  DEFAULT_SAMPLING_CONFIG,
  'null falls back to defaults',
);
assert.deepEqual(
  normalizeSamplingConfig({}),
  DEFAULT_SAMPLING_CONFIG,
  'empty object falls back to defaults',
);
assert.deepEqual(
  normalizeSamplingConfig({ intervalSeconds: 30 }),
  { scanLanes: 0, enhanced: true, minimumScore: 0, intervalSeconds: 30, maxFallbackFrames: 12, maxSceneFrames: 96, resultLimit: 24, relativeFloor: 0.85, duplicateThreshold: 0.985, longVideoSeconds: 60 },
  'partial patch keeps defaults for the remaining fields',
);
assert.deepEqual(
  normalizeSamplingConfig({ intervalSeconds: 0, maxFallbackFrames: 999, maxSceneFrames: -3 }),
  { scanLanes: 0, enhanced: true, minimumScore: 0, intervalSeconds: 1, maxFallbackFrames: 480, maxSceneFrames: 1, resultLimit: 24, relativeFloor: 0.85, duplicateThreshold: 0.985, longVideoSeconds: 60 },
  'out-of-range values are clamped to the documented bounds',
);
assert.deepEqual(
  normalizeSamplingConfig({ intervalSeconds: 'abc', maxFallbackFrames: 5, maxSceneFrames: 5 }),
  { scanLanes: 0, enhanced: true, minimumScore: 0, intervalSeconds: 15, maxFallbackFrames: 5, maxSceneFrames: 5, resultLimit: 24, relativeFloor: 0.85, duplicateThreshold: 0.985, longVideoSeconds: 60 },
  'non-numeric fields fall back independently',
);
assert.deepEqual(
  normalizeSamplingConfig({
    resultLimit: 0, relativeFloor: 2, duplicateThreshold: -1, longVideoSeconds: 5,
  }),
  { scanLanes: 0, enhanced: true, minimumScore: 0, intervalSeconds: 15, maxFallbackFrames: 12, maxSceneFrames: 96, resultLimit: 1, relativeFloor: 1, duplicateThreshold: 0, longVideoSeconds: 10 },
  'search parameters are clamped to their documented bounds',
);
assert.deepEqual(
  normalizeSamplingConfig({
    resultLimit: 'abc', relativeFloor: 'abc', duplicateThreshold: 'abc', longVideoSeconds: 'abc',
  }),
  DEFAULT_SAMPLING_CONFIG,
  'non-numeric search parameters fall back independently',
);

// tsx runs under Node: no localStorage, so reads must degrade to defaults
// and writes must be safe no-ops.
assert.deepEqual(
  readSamplingConfig(),
  DEFAULT_SAMPLING_CONFIG,
  'read outside a browser returns defaults',
);
assert.equal(
  writeSamplingConfig(DEFAULT_SAMPLING_CONFIG),
  undefined,
  'write outside a browser is a no-op',
);

// mediaFrames consumes the config: explicit caps are honored, and the
// default resolves through readSamplingConfig (no stored config → 96).
const mediaFrames = await import('./mediaFrames');
const boundaries = [10, 20, 30];
assert.equal(
  mediaFrames.sceneAwareSamplePlan(120, boundaries).length,
  4,
  'default scene cap applies when no sampling config is stored',
);
assert.equal(
  mediaFrames.sceneAwareSamplePlan(120, boundaries, 2).length,
  2,
  'an explicit scene cap overrides the stored/default config',
);

const storage = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
} });
try {
  writeSamplingConfig({ ...DEFAULT_SAMPLING_CONFIG, minimumScore: 0.39 });
  assert.equal(readSamplingConfig(true).minimumScore, 0);
  writeSamplingConfig({ ...DEFAULT_SAMPLING_CONFIG, minimumScore: 0.31 }, true);
  assert.equal(readSamplingConfig(true).minimumScore, 0.31);
  assert.equal(readSamplingConfig().minimumScore, 0.39);
  const { beginRebuild, verifiedAssets, switchTarget } = await import('./prepareSemanticModel');
  const policy = 'dense1:3:96:96:60';
  const legacyFirst = [{}, { samplingKey: policy + ':uniform:unsupported' }];
  assert.equal(slotPolicy(legacyFirst), policy);
  assert.equal(slotPolicy([...legacyFirst, { samplingKey: 'fast' }]), null);
  assert.equal(slotPolicy([{}]), undefined);
  const changed = { ...DEFAULT_SAMPLING_CONFIG, intervalSeconds: 1, minimumScore: 0.31, resultLimit: 8 };
  const retry = slotSamplingConfig(policy + ':uniform:unsupported', changed);
  assert.equal(samplingKey(retry), policy);
  assert.equal(retry.minimumScore, 0.31);
  assert.equal(retry.resultLimit, 8);
  assert.equal(slotSamplingConfig('invalid', changed), changed);
  const first = beginRebuild('p~next', policy);
  assert.equal(first.resume, false);
  assert.equal(beginRebuild('p~next', policy).resume, true);
  assert.equal(beginRebuild('p~next', policy + '0').resume, false);
  const sample = { assetId: 'a', sampleTime: 0, scopeId: 'p~next', samplingKey: policy,
    generation: first.since + '-uuid', vector: new Float32Array(512) };
  assert.equal(verifiedAssets([sample], 'p~next', policy, first.since).size, 1);
  assert.equal(verifiedAssets([sample], 'p~next', policy, first.since + 1).size, 0);
  assert.equal(verifiedAssets([sample], 'p~next', 'other').size, 0);
  assert.deepEqual(switchTarget('p~next', [sample], 1, 'other'), { scope: 'p~next', policy });
  assert.deepEqual(switchTarget('p~next', [sample], 2, 'other'), { scope: 'p', policy: 'other' });
  assert.equal(switchTarget('p~next', [sample, { ...sample, assetId: 'b', samplingKey: 'fast' }],
    2, policy).scope, 'p', 'conflicting policies must be rebuilt separately');
  assert.equal(switchTarget('p~next', [sample, { ...sample, assetId: 'b', samplingKey: undefined }],
    2, policy).scope, 'p~next', 'legacy unversioned rows are still usable');
  assert.equal(verifiedAssets([sample, { ...sample, vector: new Float32Array(768) }], 'p~next', policy).size, 0);
} finally { Reflect.deleteProperty(globalThis, 'localStorage'); }

console.log('samplingConfig.verify: all assertions passed');
