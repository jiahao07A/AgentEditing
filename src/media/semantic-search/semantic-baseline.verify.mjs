// Run from any directory. Only the synthetic fixtures are read.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { evaluate } from './evaluation/report.mjs';

const run = (...args) => spawnSync(process.execPath, ['semantic-baseline.mjs', ...args], {
  cwd: fileURLToPath(new URL('.', import.meta.url)), encoding: 'utf8',
});
const legacy = run('evaluation/legacy.json');
assert.equal(legacy.status, 0, legacy.stderr);
assert.equal(legacy.stdout.replaceAll('\r', ''), `A {
  matchedQueries: 1,
  negativeQueries: 1,
  precision5: 0.2,
  hit5: 1,
  hit20: 1,
  falsePositiveRate: 0,
  warmP50: 11,
  warmP95: 40
}
B {
  matchedQueries: 1,
  negativeQueries: 1,
  precision5: 0,
  hit5: 0,
  hit20: 0,
  falsePositiveRate: 1,
  warmP50: 3,
  warmP95: 6
}
`);
assert.match(legacy.stderr, /legacy/);
const abcd = run('evaluation/legacy-abcd.json');
assert.equal(abcd.status, 0, abcd.stderr);
assert.match(abcd.stdout, /C \{[^}]*hit5: 1,[^}]*warmP95: 7[^}]*\}\s*D \{[^}]*hit5: 0,/);
assert.notEqual(run('evaluation/legacy.json', '--groups=A').status, 0);
const legacyProbe = (a, b, extra = {}) => spawnSync(process.execPath, ['--input-type=module', '-e', `
  import { reproduceLegacy } from './evaluation/legacy.mjs';
  reproduceLegacy(${JSON.stringify([a, b].map((warmMs, i) => ({
    ...extra,
    labels: i ? [] : [['a', 1, 2]], A: { hits: [], warmMs }, B: { hits: [], warmMs: [10] },
  })))});
`], { cwd: fileURLToPath(new URL('.', import.meta.url)), encoding: 'utf8' });
const sparse = legacyProbe([], [11, 12, 40]);
assert.equal(sparse.status, 0, sparse.stderr);
assert.match(sparse.stdout, /A \{[^}]*warmP50: 12,[^}]*warmP95: 40/);
assert.equal(legacyProbe([], []).status, 1);
assert.equal(legacyProbe([], [11, 12, 40], { C: null, D: null }).stdout, sparse.stdout);
assert.equal(legacyProbe([], [11], { C: { hits: [], warmMs: [1] }, D: null }).status, 1);

const example = run('evaluation/example.json');
assert.equal(example.status, 0, example.stderr);
const report = JSON.parse(example.stdout);
const expected = JSON.parse(readFileSync(new URL('./evaluation/expected.json', import.meta.url), 'utf8'));
assert.deepEqual(report, expected);
assert.equal(run('evaluation/example.json').stdout, example.stdout);
assert.equal(run('evaluation/example.json', '--groups=E').stdout, example.stdout);
assert.equal(report.groups.A, '未测');
assert.equal(report.groups.E.all.queries, 3);
assert.equal(report.groups.E.all.failureRate.numerator, 2);
assert.equal(report.groups.E.all.falsePositiveRate.denominator, 1);

const fixture = () => JSON.parse(readFileSync(new URL('./evaluation/example.json', import.meta.url), 'utf8'));
function reject(change) {
  const input = fixture();
  const q = input.queries[0];
  change(input, q, q.runs.E);
  assert.throws(() => evaluate(input));
}
for (const change of [
  d => d.schemaVersion++, d => d.timeUnit = 's', d => d.protocol = 'old',
  d => { d.schemaVersion = 2; d.protocol = 'segment-v1'; },
  (_, q, r) => r.poolCandidateIds.push('exact'), (_, q, r) => r.poolCandidateIds.push('missing'),
  (_, q, r) => delete r.poolCandidateIds, (_, q, r) => r.poolSize = 2,
  d => d.queries[1].id = 'q1', d => d.groups.H = d.groups.E,
  (_, q) => q.runs = {}, (_, q) => q.labels.push(q.labels[0]),
  (_, q) => q.labels[0].startMs = 10001, (_, q) => q.positive = false,
  (_, q) => q.category = 'direction', (_, q) => q.category = 'multi',
  (_, q, r) => r.configId = 'old', (_, q, r) => r.datasetVersion = 'old',
  (_, q, r) => r.warm.splice(2), (_, q, r) => r.warm[0].firstMs = Infinity,
  (_, q, r) => delete r.warm[0].status, (_, q, r) => delete r.warm[0].completeMs,
  (_, q, r) => r.warm[3].firstMs = 10, (_, q, r) => r.warm.push({ status: 'fallback', firstMs: 1 }),
  (_, q, r) => r.warm[0].completeMs = 9, (_, q, r) => r.status = 'error',
  (_, q, r) => r.status = 'fallback', (_, q, r) => delete r.final,
  (_, q, r) => r.final[0].candidateId = 'missing', (_, q, r) => r.final[0].endMs = 8000,
  (_, q, r) => r.candidates[0].rawScore = NaN, (_, q, r) => r.candidates[0].sampleMs = 60000,
  (_, q, r) => r.candidates[1].id = 'wide', (_, q, r) => r.final[1].rank = 4,
]) reject(change);
assert.notEqual(run('evaluation/example.json', '--groups=B').status, 0);
assert.notEqual(run('evaluation/example.json', '--groups=E,E').status, 0);
const many = fixture();
for (const g of 'ABCDFG') {
  many.groups[g] = { ...many.groups.E, configId: g };
  for (const q of many.queries) q.runs[g] = { ...structuredClone(q.runs.E), configId: g };
}
for (const group of Object.values(evaluate(many).groups)) assert.equal(group.all.queries, 3);
assert.equal(evaluate(many, ['F']).groups.E, '未测');
const evidence = structuredClone(many);
const multi = evidence.queries[0];
multi.labels[0].startMs = 7999;
multi.category = 'multi';
multi.required.push('rain');
for (const r of Object.values(multi.runs)) r.final[0].conditions.push('rain');
const other = multi.runs.F;
other.final[0].conditions = ['rain', 'phone', 'irrelevant'];
assert.equal(evaluate(evidence).groups.F.all.hit5.value, 1);
other.final[0].conditions = ['phone'];
assert.throws(() => evaluate(evidence, ['E']), /q1.*E.*F/);
other.final[0].startMs++;
assert.equal(evaluate(evidence).groups.F.all.hit5.value, 0);
other.final[0].startMs--;
multi.labels[0].startMs = 8000;
assert.throws(() => evaluate(evidence, ['E']), /q1.*人工标注.*F.*8000.*10000/);
other.candidates[1].sourceRevision = 'old';
assert.equal(evaluate(evidence).groups.F.all.hit5.value, 0);
delete many.queries[0].runs.A;
assert.throws(() => evaluate(many, ['F']), /不完整/);
console.log('legacy, A–G selection and input validation: ok');

function scenario(change) {
  const d = fixture();
  const q = d.queries[0];
  change(q, q.runs.E);
  return evaluate(d).groups.E;
}
const first = report.groups.E.all;
assert.equal(first.hit5.value, 1);
assert.equal(first.precision5.value, 0.2);
assert.equal(first.shortCoverage.value, 1);
assert.equal(report.groups.E.details[0].precisionCeiling, 0.2);
const wide = scenario((q, r) => {
  r.candidates.pop();
  r.poolCandidateIds = ['wide'];
  r.final = [{ ...r.final[1], rank: 1 }];
});
assert.equal(wide.all.candidateHit5.value, 0);
assert.equal(wide.all.windowHit5.value, 1);
assert.equal(wide.all.hit20.value, 0);
assert.equal(wide.all.shortCoverage.value, 1);
assert.equal(wide.details[0].bestOverlap, 1 / 30);
assert.equal(wide.details[0].bestTiou, 0);
for (const rank of [5, 6, 20, 21, 50, 51]) {
  const { all } = scenario((q, r) => {
    const c = r.candidates[1];
    const h = r.final[0];
    r.candidates = Array.from({ length: rank }, (_, i) => ({
      ...c, rawRank: i + 1, id: String(i), sourceRevision: i + 1 === rank ? 'v1' : 'stale',
    }));
    r.final = r.candidates.map(c => ({ ...h, candidateId: c.id, rank: c.rawRank }));
    r.poolCandidateIds = r.candidates.map(c => c.id);
  });
  for (const n of [5, 20, 50]) {
    assert.equal(all['candidateHit' + n].value, Number(rank <= n));
    assert.equal(all['windowHit' + n].value, Number(rank <= n));
    if (n < 50) assert.equal(all['hit' + n].value, Number(rank <= n));
  }
}
assert.equal(scenario(q => q.labels[0].startMs = 9999).all.hit5.value, 0);
assert.equal(scenario((q, r) => {
  q.labels[0].startMs = 10000;
  q.labels[0].endMs = 12000;
  r.candidates[0].endMs = 10000;
}).all.windowHit50.value, 0);
assert.throws(() => scenario(q => {
  q.category = 'multi';
  q.required.push('rain');
}), /q1.*人工标注.*E/);
assert.equal(scenario((q, r) => {
  q.category = 'multi';
  q.required.push('rain');
  r.final[0].startMs++;
}).byCategory.multi.hit5.value, 0);

// First result matches either label at exactly .5, second matches only the first.
// Greedy matching would count just one if the earlier label appeared first.
function ambiguous(reverse, duplicate) {
  return scenario((q, r) => {
    if (!duplicate) q.labels.push({ ...q.labels[0], startMs: 10000, endMs: 12000 });
    if (reverse) q.labels.reverse();
    r.final[0].endMs = 12000;
    r.final[1].startMs = 8000;
    r.final[1].endMs = 10000;
  });
}
assert.equal(ambiguous(false, false).all.precision5.value, 0.4);
assert.deepEqual(ambiguous(false, false), ambiguous(true, false));
assert.equal(ambiguous(false, true).all.precision5.value, 0.2);
const duplicate = scenario((q, r) => {
  q.labels.push({ ...q.labels[0], startMs: 10000, endMs: 12000 });
  for (const h of r.final) Object.assign(h, { startMs: 8000, endMs: 12000 });
});
assert.equal(duplicate.all.precision5.value, 0.2);
assert.equal(duplicate.details[0].matches20, 1);
reject((_, q, r) => {
  Object.assign(r.final[1], { startMs: 8000, endMs: 10000, conditions: [] });
});
const noPromotion = scenario((q, r) => {
  r.candidates = Array.from({ length: 6 }, (_, i) => ({ ...r.candidates[1], id: String(i), rawRank: i + 1 }));
  r.poolCandidateIds = ['0', '1'];
  r.final = r.candidates.map((c, i) => ({
    ...r.final[0], candidateId: c.id, rank: i + 1, startMs: i < 5 ? 0 : 8000,
  }));
});
assert.equal(noPromotion.all.hit5.value, 0);
assert.equal(noPromotion.all.hit20.value, 1);
assert.equal(noPromotion.details[0].bestOverlap, 0.2);
assert.equal(noPromotion.details[0].bestTiou, 0);
assert.equal(noPromotion.details[0].bestOverlapAll, 1);
console.log('candidate cutoffs, tIoU, conditions and unique matching: ok');

function directions(modify = () => {}) {
  const d = fixture();
  const a = d.queries[0];
  Object.assign(a, { category: 'direction', pairId: 'pair', variant: 'real' });
  const r = a.runs.E;
  Object.assign(r.candidates[0], { startMs: 0, endMs: 2000 });
  Object.assign(r.final[1], { endMs: 2000, conditions: [] });
  const b = structuredClone(a);
  b.id = 'opposite';
  Object.assign(b.labels[0], { startMs: 0, endMs: 2000 });
  b.runs.E.final[1].conditions = ['phone'];
  // The same final order helps a, but harms b. Reversed observations are diagnostic.
  d.queries = [a, b, ...[a, b].map(q => ({ ...structuredClone(q), id: q.id + '-rev', variant: 'reversed' }))];
  modify(r, b.runs.E, a, b);
  return evaluate(d).groups.E;
}
const pair = directions();
assert.equal(pair.all.queries, 2);
assert.equal(pair.all.directionRate.value, 0.5);
assert.equal(pair.all.pairedWinRate.value, 0.5);
assert.equal(pair.reversed.queries, 2);
assert.equal(pair.reversed.directionRate.value, 0.5);
const filtered = directions(r => {
  r.candidates.splice(1, 0, { ...r.candidates[0], id: 'duplicate', rawRank: 2 });
  r.candidates[2].rawRank = 3;
});
assert.deepEqual(filtered.all.pairedWinRate, { numerator: 1, denominator: 2, value: 0.5 });
assert.equal(directions(r => {
  for (let i = 0; i < 5; i++) r.candidates.unshift({ ...r.candidates[0], id: 'skip' + i });
  r.candidates.forEach((c, i) => c.rawRank = i + 1);
}).details[0].candidateHit5, false);
const overlapping = directions((ra, rb, a, b) => {
  Object.assign(b.labels[0], { startMs: 6001, endMs: 8001 });
  for (const [r, q] of [[ra, a], [rb, b]]) {
    r.candidates = [{ ...r.candidates[1], rawRank: 1, sampleMs: 8000 }];
    r.poolCandidateIds = ['exact'];
    r.final = [{ ...r.final[0], startMs: q.labels[0].startMs, endMs: q.labels[0].endMs }];
  }
});
assert.equal(overlapping.all.pairedWinRate.value, '未测');
assert.equal(overlapping.all.directionRate.value, 1);
assert.deepEqual(overlapping.details[0].ambiguousPoolIds, ['exact']);
const tied = directions(r => r.final[1].rank = 1);
assert.equal(tied.all.directionRate.value, 0);
assert.equal(tied.all.pairedWinRate.value, 0);
const absent = directions(r => { r.final.pop(); r.poolCandidateIds = []; });
assert.equal(absent.all.directionRate.value, 0.5);
assert.equal(absent.all.pairedWinRate.denominator, 1);
assert.equal(absent.all.reverseMissing, 1);
assert.equal(directions(r => r.final = []).all.directionRate.value, 0);
assert.equal(directions(r => r.final = []).all.pairedWinRate.value, 0);
assert.equal(directions(r => {
  const correct = r.final.shift();
  for (let i = 0; i < 4; i++) {
    r.candidates.push({ ...r.candidates[0], rawRank: i + 3, id: 'other' + i, assetId: 'x' + i });
    r.final.unshift({ ...correct, candidateId: 'other' + i });
  }
  r.final.push(correct);
  r.final.forEach((h, i) => h.rank = i + 1);
}).all.directionRate.value, 0);
console.log('paired directions, ties, missing opponents and reverse isolation: ok');

assert.deepEqual(first.firstMs, { n: 6, p50: 15, p95: 30, median: 17.5 });
assert.deepEqual(first.completeMs, { n: 6, p50: 45, p95: 60, median: 47.5 });
assert.deepEqual(first.coldMs, { n: 2, p50: 100, p95: 200, median: 150 });
assert.deepEqual(first.bestTiou, { n: 1, p50: 1, p95: 1, median: 1 });
assert.equal(wide.all.bestTiou.median, 0);
assert.equal(report.groups.E.config.diskDeltaBytes, 512);
const mixed = report.groups.E.byCategory.ordinary;
assert.equal(mixed.failureRate.value, 1);
assert.equal(mixed.warmFailureRate.value, 1 / 4);
assert.equal(mixed.firstMs.n, 3);
assert.equal(mixed.hit5.value, 1);
assert.equal(first.timeouts, 2);
assert.equal(first.warmFailureRate.value, 1 / 7);
const unstable = scenario((q, r) => {
  r.warm = [
    { status: 'error', elapsedMs: 12 },
    { status: 'fallback', reason: 'timeout', firstMs: 7 },
    { status: 'timeout', elapsedMs: 600 },
  ];
}).byCategory.ordinary;
assert.equal(unstable.failureRate.numerator, 1);
assert.equal(unstable.warmFailureRate.value, 1);
assert.equal(unstable.warmFallbackRate.value, 1 / 3);
assert.equal(unstable.warmErrors, 1);
assert.equal(unstable.warmTimeouts, 2);
assert.equal(unstable.firstMs.n, 1);
assert.equal(unstable.completeMs.p95, '未测');
assert.equal(unstable.hit5.value, 1);
const fallback = scenario((q, r) => {
  r.status = 'fallback';
  r.reason = 'timeout';
  r.warm = r.warm.map(() => ({ status: 'fallback', reason: 'timeout', firstMs: 40 }));
}).all;
assert.equal(fallback.timeouts, 2);
assert.equal(fallback.hit5.value, 1);
assert.equal(fallback.failureRate.value, 2 / 3);
assert.equal(fallback.fallbackRate.value, 1 / 3);
assert.equal(fallback.completeMs.n, 3);
const failed = scenario((q, r) => {
  q.runs.E = { configId: r.configId, datasetVersion: r.datasetVersion, status: 'error', elapsedMs: 20 };
}).byCategory.ordinary;
assert.equal(failed.errors, 1);
assert.equal(failed.precision5.value, '未测');
assert.equal(failed.coldMs.p95, '未测');
assert.equal(failed.warmFailureRate.value, '未测');
const retry = scenario((q, r) => {
  q.runs.E = { configId: r.configId, datasetVersion: r.datasetVersion, status: 'error', elapsedMs: 20, warm: r.warm };
}).byCategory.ordinary;
assert.equal(retry.hit5.value, '未测');
assert.equal(retry.warmFailureRate.value, 0.25);
assert.equal(retry.firstMs.n, 3);
const partial = fixture();
const timedOut = partial.queries[2].runs.E;
timedOut.warm = [{ status: 'timeout', elapsedMs: 130 }];
assert.equal(evaluate(partial).groups.E.all.warmFailureRate.value, 2 / 8);
timedOut.warm.push({ status: 'ok', firstMs: 7, completeMs: 42 });
const observed = evaluate(partial).groups.E.all;
assert.equal(observed.warmFailureRate.value, 2 / 9);
assert.equal(observed.firstMs.n, 7);
assert.equal(observed.falsePositiveRate.denominator, 1);
delete timedOut.warm[0].elapsedMs;
assert.throws(() => evaluate(partial), /warm\/0.*elapsedMs/);
const simple = fixture();
simple.groups.E.rerank = false;
for (const q of simple.queries) q.runs.E.warm?.forEach(t => delete t.completeMs);
simple.queries[1].runs.E = simple.queries[0].runs.E;
const simpleResult = evaluate(simple).groups.E.all;
assert.equal(simpleResult.completeMs.n, 0);
assert.equal(simpleResult.falsePositiveRate.value, 1);
console.log('latency, failure, fallback and negative denominators: ok');

reject((d, q) => q.labels.push({ ...q.labels[0], sourceRevision: 'v2' }));
reject((d, q) => {
  Object.assign(q, { category: 'direction', variant: 'real', pairId: 'one' });
  d.queries.push({ ...q, id: 'other' });
});
assert.equal(scenario((q, r) => {
  r.candidates[1].sampleMs = 10000;
  r.candidates[1].endMs = 11000;
}).all.candidateHit5.value, 0);
console.log('label version consistency, opposite labels and exclusive endpoint: ok');
