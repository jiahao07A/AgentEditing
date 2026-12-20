// Shared cold-start timing must not weaken legacy segment-v2 validation.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluate } from '../report.mjs';

const sample = JSON.parse(readFileSync(new URL('../example.json', import.meta.url), 'utf8'));
const batch = structuredClone(sample);
batch.groups = { F: { ...sample.groups.E, coldScope: 'shared-batch' } };
batch.queries = batch.queries.slice(0, 2);
for (const [i, q] of batch.queries.entries()) {
  q.runs = { F: { ...q.runs.E, coldMs: i ? null : 100 } };
}
const result = evaluate(batch).groups.F.all;
assert.deepEqual(result.coldMs, { n: 1, p50: 100, p95: 100, median: 100 });
assert.equal(result.firstMs.n, evaluate(sample).groups.E.all.firstMs.n);
batch.queries[1].runs.F.coldMs = 200;
assert.throws(() => evaluate(batch));
batch.queries[0].runs.F.coldMs = null;
assert.throws(() => evaluate(batch));
sample.queries[1].runs.E.coldMs = null;
assert.throws(() => evaluate(sample));
sample.groups.E.coldScope = 'shared-batch';
assert.throws(() => evaluate(sample));
console.log('PASS one shared cold observation, legacy cold validation, warm sample count');
