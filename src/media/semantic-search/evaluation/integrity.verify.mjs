import assert from 'node:assert/strict';
import { assertReview, reviewDigest } from './review-version.mjs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { readdirSync, mkdtempSync, existsSync, mkdirSync } from 'node:fs';
import { collectAttempt } from './attempt.mjs';
import { read, save, groupPolicy } from './experiment.mjs';
import {
  digest,
  reportStage,
  childDir,
  verifyRoot,
  comparePolicy,
  observedPoint,
  warmResult,
  assertComplete,
} from './integrity.mjs';

assert.throws(() => verifyRoot(resolve('.'), resolve('node_modules'), true), /protected/);
assert.throws(() => verifyRoot(resolve('src'), resolve('node_modules'), true), /protected/);
const policy = { revision: 'x', config: { intervalSeconds: 15 }, backend: 'directml' };
assertReview(reviewDigest);
assert.throws(
  () => assertReview(digest(JSON.stringify({ decision: 'excluded', conditions: [] }))),
  /registration/,
);
const meta = { ...policy, ffprobe: 'a', weights: [{ path: 'model.onnx', sha256: 'w' }] };
const bound = groupPolicy('A', meta);
assert.throws(() => comparePolicy(bound, groupPolicy('A', { ...meta, ffprobe: 'b' })), /drift/);
assert.throws(
  () => comparePolicy(bound, groupPolicy('A', { ...meta, weights: [{ path: 'model.onnx', sha256: 'v' }] })),
  /drift/,
);
assert.throws(() => comparePolicy(policy, { ...policy, config: { intervalSeconds: 3 } }), /drift/);
assert.throws(() => comparePolicy(policy, { ...policy, revision: 'y' }), /drift/);
assert.equal(observedPoint(120000, [0, 40, 80, 120, 160]).frameIndex, 3);
assert.throws(() => observedPoint(null, [0, 40]), /unverified/);
assert.throws(() => observedPoint(122000, [0, 40, 80, 120, 160]), /unverified/);
const primary = [{ assetId: 'a', sampleTime: 2, score: 0.9, start: 0, end: 4 }];
for (const change of [{ end: 5 }, { score: 0.91 }, { sampleTime: 3 }]) {
  const other = [{ ...primary[0], ...change }];
  const warm = warmResult(primary, other, 20, 15);
  assert.equal(warm.identical, false);
  assert.deepEqual(warm.hits, other);
}
assert(warmResult(primary, primary, 20, 15).identical);
const warm = warmResult(primary, primary, 20, 15);
const ok = { status: 'ok', hits: primary, warm: [warm, warm, warm] };
assert.throws(() => assertComplete({ ...ok, warm: [warm, warm, { status: 'timeout' }] }), /incomplete/);
assert.throws(() => assertComplete({ ...ok, warm: [warm, warm] }), /incomplete/);
assert.throws(() => assertComplete({ ...ok, status: 'error' }), /incomplete/);
console.log('PASS protected output, config drift, decoded PTS, content changes and incomplete attempts');

// Synthetic journals only; don't use a real project or its source media.
const sandbox = mkdtempSync(join(tmpdir(), 'ae-segment-audit-'));
const input = join(sandbox, 'input', 'formal');
mkdirSync(input, { recursive: true });
assert.throws(() => verifyRoot(input, input, true), /protected/);
assert.deepEqual(readdirSync(input), []);
const root = childDir(sandbox, 'run1', true);
assert.equal(verifyRoot(root, input, true), root);
const identity = { id: 'anonymous', model: 'A', vectors: { A: 'v' } };
const failed = join(root, 'failed');
let starts = 0;
function failLastWarm() {
  starts++;
  const path = childDir(failed, 'observations', true);
  save(join(path, 'A.json'), { status: 'ok', hits: primary, vectorHash: 'v' });
  save(join(path, 'A0.json'), warm);
  save(join(path, 'A1.json'), warm);
  save(join(path, 'error.json'), { step: 'A2', status: 'error' });
  return { status: 1, stderr: 'third warm failed' };
}
assert.throws(() => collectAttempt(failed, identity, failLastWarm), /third warm/);
assert.throws(() => collectAttempt(failed, identity, failLastWarm), /Incomplete attempt/);
assert.equal(starts, 1);
assert.equal(read(join(failed, 'failure.json')).status, 'error');
assert.deepEqual(read(join(failed, 'observations/A.json')).hits, primary);
const timeout = join(root, 'timeout');
assert.throws(() => collectAttempt(timeout, identity, () => ({ status: null, error: { code: 'ETIMEDOUT' } })));
assert.equal(read(join(timeout, 'failure.json')).status, 'timeout');
assert.throws(() => collectAttempt(timeout, identity, failLastWarm), /Incomplete attempt/);
assert.throws(() => verifyRoot(root, input, true), /empty/);
const incomplete = reportStage(root, 'calibration', false);
save(join(incomplete.dir, 'partial.json'), {});
assert(!existsSync(join(root, 'calibration-report')));
const retry = reportStage(root, 'calibration', false);
save(join(retry.dir, 'lock.json'), { done: true });
retry.publish();
assert(!existsSync(join(root, 'calibration-report/partial.json')));
assert.throws(() => reportStage(root, 'calibration', false), /published/);
const other = childDir(sandbox, 'run2', true);
const next = reportStage(other, 'calibration', false);
save(join(next.dir, 'lock.json'), { done: false });
next.publish();
assert.equal(read(join(root, 'calibration-report/lock.json')).done, true);
console.log('PASS third warm failure, timeout, immutable primary, incomplete report retry and new run');
