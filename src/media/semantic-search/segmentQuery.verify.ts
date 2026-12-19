import { indexQueue, indexHealth, pendingIndexAssets } from './semanticOperations';
import { createScanQueue, scanConcurrency, scanForIndex } from './indexSceneScan';
import assert from 'node:assert/strict';
import type { MediaAsset } from '../../editor/types';
import { visualMediaSearchHits } from '../searchMedia';
import { enhancedPlan, nearlyStatic, sceneAwareSamplePlan } from './mediaFrames';
import { DEFAULT_SAMPLING_CONFIG as defaults, samplingKey } from './samplingConfig';
import { scopedAssets, visualSegments } from './segmentQuery';

for (const cuts of [[], null]) {
  const times = enhancedPlan(10, cuts).map(p => p.sampleTime);
  assert.ok(times[0]! < 0.5 && times[1] === 5 && times.at(-1)! > 9.5);
}
assert.equal(sceneAwareSamplePlan(1800, []).length, 1);
const long = enhancedPlan(1800, []);
assert.equal(long.length, 96);
assert.ok(long.some(p => p.sampleTime > 350 && p.sampleTime < 370));
const frame = (value: number) => ({ sampleTime: 0, width: 1, height: 1,
  data: new Uint8ClampedArray([value, value, value, 255]) });
assert.ok(nearlyStatic(frame(0), frame(0)));
assert.ok(!nearlyStatic(frame(0), frame(220)));
const still = { ...frame(0), width: 200, height: 100, data: new Uint8ClampedArray(80000) };
const detail = { ...still, data: still.data.slice() };
detail.data.fill(255, 0, 400);
assert.ok(!nearlyStatic(still, detail));
assert.ok(!nearlyStatic(frame(0), { ...frame(0), sceneId: 'cut' }));
assert.ok(enhancedPlan(120, [30, 30.5, 60, 90], { ...defaults, maxSceneFrames: 3 })
  .some(p => p.sceneStart === 30 && p.sceneEnd === 30.5));
assert.notEqual(samplingKey(), samplingKey({ ...defaults, enhanced: false }));
assert.equal(samplingKey(), samplingKey({ ...defaults, resultLimit: 1 }));

const assets: MediaAsset[] = Array.from({ length: 120 }, (_, i) => ({
  id: String(i), name: String(i), sourceRevision: 'v1', kind: i < 10 ? 'image' : 'video',
  width: 1920, height: 1080, src: '/test', durationInFrames: 3000,
  favorite: i >= 15, folderId: i < 20 ? 'root' : 'child',
}));
const scope = { fps: 30, folders: [{ id: 'root', name: 'A' }, { id: 'child', parentId: 'root', name: 'B' }],
  currentFolderId: 'root', usedAssetIds: new Set(['15']), selected: new Set(['16']),
  type: 'video', favoritesOnly: true };
const eligible = scopedAssets(assets, scope, { range: 'tree', unused: true, orientation: 'wide' });
assert.equal(eligible.length, 104);
assert.equal(scopedAssets(assets, scope, { range: 'folder' }).length, 5);
assert.equal(scopedAssets(assets, scope, { range: 'selected' }).length, 1);
assert.equal(scopedAssets(assets, scope, { orientation: 'tall' }).length, 0);
const records = assets.map((a, i) => ({ assetId: a.id, scopeId: 'p', sourceRevision: 'v1',
  vector: [i < 16 ? 1 : 0.6, 0.8], sampleTime: 5 }));
for (const n of [5, 24, 50, 100]) {
  const hits = visualSegments(records, [1, 0], eligible, 30, 0, n);
  assert.equal(hits.length, n);
  assert.deepEqual(visualMediaSearchHits(hits, eligible).slice(0, 5).map(h => h.assetId),
    hits.slice(0, 5).map(h => h.assetId));
}
const first = records[16]!;
const multiple = [first, { ...first, sampleTime: 6 }, { ...first, sampleTime: 99.9 }];
const segments = visualSegments(multiple, [1, 0], eligible, 30);
assert.deepEqual(segments.map(h => [h.start, h.end]), [[3, 8], [96, 100]]);
assert.equal(visualSegments([{ ...first, sourceRevision: 'v0' }], [1, 0], eligible, 30).length, 0);
assert.equal(visualSegments(multiple, [-1, 0], eligible, 30).length, 0);
assert.equal(visualSegments(multiple, [1, 0], eligible, 30, 0, 5, { ...defaults, minimumScore: 0.7 }).length, 0);
assert.equal(visualSegments([{ ...first, sceneStart: 4, sceneEnd: 6 }], [1, 0], eligible, 30, 3).length, 0);
console.log('segmentQuery.verify: ok');

const input = [85500, 450, 3000, 150].map(durationInFrames => ({ ...assets[16]!, durationInFrames }));
assert.deepEqual(indexQueue(input).map(a => a.durationInFrames), [450, 150, 3000, 85500]);
assert.equal(input[0]!.durationInFrames, 85500);
const originalFetch = globalThis.fetch;
try {
  const methods: string[] = [];
  globalThis.fetch = async (_, init) => {
    methods.push(init?.method ?? 'GET');
    init?.signal?.addEventListener('abort', () => methods.push('close'));
    return new Response('{"progress":0.2}\n{"cuts":[3.5]}\n');
  };
  const updates: number[] = [];
  const control = new AbortController();
  const src = '/media/uploads/demo.mp4';
  assert.deepEqual(await scanForIndex(src, 10, 100, control.signal, (_, n) => updates.push(n!)), [3.5]);
  assert.deepEqual(updates, [0, 20]);
  await assert.rejects(scanForIndex(src, 10, 100, control.signal, (_, n) => {
    if (n === 20) control.abort();
  }), { name: 'AbortError' });
  assert.deepEqual(methods, ['POST', 'close', 'POST', 'close']);
  globalThis.fetch = async () => Response.json({}, { status: 503 });
  assert.equal(await scanForIndex(src, 5, 100, new AbortController().signal, () => {}), null);
} finally {
  globalThis.fetch = originalFetch;
}
console.log('index queue, scene progress, cancellation and fallback: ok');

assert.deepEqual([4, 8, 24].map(cores => scanConcurrency(cores)), [1, 2, 3]);
assert.equal(scanConcurrency(24, 1), 1);
assert.equal(scanConcurrency(24, 0, true), 1);
assert.equal(scanConcurrency(24, 2, true), 2);
assert.equal(samplingKey({ ...defaults, scanLanes: 3 }), samplingKey(defaults));
const videos = assets.slice(20, 32).map((a, i) => ({ ...a, src: '/media/uploads/' + i }));
let active = 0, peak = 0, launched = 0;
const scan = createScanQueue(videos, new AbortController().signal, 3, 30, async src => {
  launched++;
  peak = Math.max(peak, ++active);
  const n = Number(src.split('/').pop());
  await new Promise(resolve => setTimeout(resolve, n === 0 ? 20 : 1));
  active--;
  return [n];
});
for (let i = 0; i < videos.length; i++) {
  assert.deepEqual(await scan(i)!(() => {}), [i]);
  assert.ok(launched <= i + 6);
}
assert.equal(peak, 3);
assert.equal(launched, videos.length);
const stopped = new AbortController();
let starts = 0;
const queued = createScanQueue(videos, stopped.signal, 1, 30, async () => {
  starts++;
  stopped.abort();
  return [];
});
await assert.rejects(queued(0)!(() => {}), { name: 'AbortError' });
assert.equal(starts, 1);
console.log('bounded parallel scene scans: ok');

const retryRecords = [
  { ...records[0]!, pendingSync: true },
  { ...records[1]!, samplingKey: 'dense1:uniform:failed' },
  records[2]!,
];
assert.deepEqual(pendingIndexAssets(assets.slice(0,3), retryRecords, false).map(a => a.id), ['0','1']);
assert.deepEqual(indexHealth(retryRecords), { fallbackCount: 1, retryCount: 1, syncCount: 1 });
assert.deepEqual(indexHealth([records[2]!]), { fallbackCount: 0, retryCount: 0, syncCount: 0 });
assert.deepEqual(pendingIndexAssets(assets.slice(0,3), records, false), []);
