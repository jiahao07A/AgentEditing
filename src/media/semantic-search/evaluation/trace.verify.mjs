import assert from 'node:assert/strict';
import { DEFAULT_SAMPLING_CONFIG as defaults } from '../samplingConfig.ts';
import { prepareRanking, stages, trace, assertProduction, frameExceptions } from './trace.mjs';
import { compileReview, metrics } from './coverage.mjs';
const assets = Array.from({ length: 60 }, (_, i) => ({
  id: 'v' + i,
  kind: 'video',
  sourceRevision: 'rev',
  durationInFrames: 3000,
  width: 1920,
  height: 1080,
}));
const records = assets.map((a, i) => ({
  assetId: a.id,
  sourceRevision: 'rev',
  sampleTime: 2,
  vector: [1 - i / 100],
}));
const project = { assets, fps: 30 };
function run(rows, config = defaults, filters, scope) {
  const input = prepareRanking(project, rows, [1], filters, scope);
  const product = stages(input, config);
  assertProduction(input, config, product);
  const diagnostic = stages(input, config, true);
  return { product, diagnostic, original: trace(input, product), open: trace(input, diagnostic) };
}
const example = run(records);
assert.equal(example.product.final.length, 16);
assert.equal(run(records, { ...defaults, resultLimit: 50 }).product.final.length, 16);
assert.equal(example.diagnostic.final.length, 50);
assert.equal(example.open.top50.raw.available, 60);
assert.equal(example.original.lineage[16].reason, 'relative');
const chain = Array.from({ length: 20 }, (_, i) => ({ ...records[0], sampleTime: 2 + 3 * i }));
const merged = run(chain);
assert.deepEqual(
  merged.product.final.map((h) => [h.start, h.end]),
  [[0, 61]],
);
assert(merged.original.lineage.slice(1).every((x) => x.mergedIntoRawRank === 1));
const split = run(
  chain.map((h, i) => ({
    ...h,
    sceneId: i < 10 ? 'left' : 'right',
    sceneStart: i < 10 ? 0 : 30,
    sceneEnd: i < 10 ? 30 : 100,
  })),
);
assert.deepEqual(
  split.product.final.map((h) => [h.start, h.end]),
  [
    [0, 30],
    [30, 61],
  ],
);
const filter = run(
  [{ ...records[0], sourceRevision: 'old' }, records[1], records[2]],
  defaults,
  { range: 'selected' },
  { selected: new Set(['v0', 'v2']) },
);
assert.deepEqual(
  filter.original.rejected.map((r) => r.reason),
  ['stale-source', 'outside-scope'],
);
assert.equal(filter.product.final[0].assetId, 'v2');
assert.equal(run([], defaults).product.final.length, 0);
assert.equal(run(records, defaults, { orientation: 'tall' }).diagnostic.final.length, 0);
assert.equal(run([{ ...records[0], sceneStart: 3, sceneEnd: 5 }]).open.lineage[0].reason, 'scene-or-length');
assert.equal(run([{ ...records[0], sampleTime: 100 }]).original.lineage[0].reason, 'outside-duration');
const sign = run([{ ...records[0], vector: [-1] }]);
assert.equal(sign.product.final.length, 0);
assert.equal(sign.diagnostic.final.length, 1);
assert.equal(run(records, { ...defaults, minimumScore: 0.98 }).product.final.length, 3);
// The 51st score bridges two otherwise separate windows on one unsegmented asset.
const bridge = run([
  { ...records[0], sampleTime: 2 },
  { ...records[0], sampleTime: 10 },
  ...records.slice(1, 49),
  { ...records[0], sampleTime: 6, vector: [0.2] },
]);
assert.equal(bridge.open.top50.merged.available, 49);
assert.equal(bridge.open.top50.merged.items[0].endMs, 12000);
assert.equal(bridge.open.lineage[50].mergedIntoRawRank, 1);
// One shot can swallow a correct window. A larger K cannot restore its length.
const label = { assetId: 'v0', sourceRevision: 'rev', startMs: 0, endMs: 4000 };
const full = prepareRanking(project, chain, [1]);
const q = { id: 'M', labels: [label], required: ['book', 'no-hands'] };
const ref = { ...label, queryId: 'M', role: 'hit', key: 'ref', conditions: q.required };
const judge = compileReview(q, [ref]);
const scores = metrics(q, full, merged.diagnostic, merged.product, judge);
assert(scores.flags.lostInMerge && scores.poolWindow20 && !scores.poolUsable20);
assert.equal(scores.loss, 'merged');
assert.equal(
  metrics(
    { labels: [{ ...label, startMs: 2100, endMs: 2300 }] },
    full,
    merged.diagnostic,
    merged.product,
    judge,
  ).flags.unsampled,
  true,
);
const near = { ...ref, key: 'near', role: 'near', startMs: 4000, endMs: 6000, conditions: ['book'] };
const extended = { ...label, endMs: 6000 };
const noProof = compileReview(q, [ref, near]);
assert(!noProof.usable(extended, label));
assert.equal(noProof.proof({ ...label, startMs: 3999, endMs: 5000 }).status, 'pending');
assert.deepEqual(noProof.proof({ ...label, sourceRevision: 'new' }).conditions, []);
assert.deepEqual(noProof.proof(near).conditions, ['book']);
const decision = {
  ...extended,
  queryId: q.id,
  refs: ['ref', 'near'],
  reason: 'hand entered',
  decision: 'excluded',
  conditions: [],
};
assert.throws(() => compileReview(q, [ref, near], [{ ...decision, refs: ['ref'] }]), /overlapping/);
const reviewed = compileReview(q, [ref, near], [decision]);
assert(!reviewed.usable(extended, label));
assert.equal(reviewed.pending.size, 0);
assert(reviewed.usable(label, label));
const testWindows = { merged: [{ ...records[0], start: 0, end: 6 }], hard: [], relative: [] };
const disallowed = metrics(q, full, testWindows, testWindows, reviewed);
assert(!disallowed.poolUsable15 && !disallowed.poolUsable20 && !disallowed.openUsable50);
assert(disallowed.poolWindow20);
const noHits = { hard: [], relative: [], merged: [] };
const acceptedWindow = { ...records[0], start: 0, end: 4 };
const removed = { ...noHits, hard: [acceptedWindow], merged: [acceptedWindow] };
const offTarget = prepareRanking(project, [{ ...records[0], sampleTime: 4 }], [1]);
const outside = metrics(q, offTarget, removed, noHits, reviewed);
assert(outside.flags.unsampled && outside.flags.filteredUsable);
assert.equal(outside.loss, 'filtered');
const short = { ...acceptedWindow, end: 6 };
const poor = metrics(q, full, { ...noHits, hard: [short] }, noHits, reviewed);
assert(poor.flags.filtered && !poor.flags.filteredUsable);
assert.equal(poor.loss, 'window');
const real = prepareRanking(project, [{ ...records[0], observedMs: 1960 }], [1]);
const test = trace(real, stages(real, defaults));
assert.equal(test.lineage[0].sampleMs, 1960);
assert.equal(test.lineage[0].requestedMs, 2000);
assert.deepEqual(frameExceptions(real), []);
const crossed = prepareRanking(
  project,
  [{ ...records[0], sampleTime: 2.01, observedMs: 1980, sceneStart: 2, sceneEnd: 3 }],
  [1],
);
const exception = frameExceptions(crossed)[0];
assert.equal(exception.reason, 'decoded-frame-outside-window');
assert.deepEqual(
  [exception.requestedMs, exception.sampleMs, exception.startMs, exception.endMs],
  [2010, 1980, 2000, 3000],
);
console.log('PASS 16/16/50, 0-61s, stale, scope, empty, duration, scene, signed scores, rank 51 merge');
