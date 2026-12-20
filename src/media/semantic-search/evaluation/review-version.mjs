import assert from 'node:assert/strict';

// This private artifact is distributed with the rerun, never in Git.
export const reviewDigest = '36f9499e22c6019871be8caf71815b1af434537f9921e972ecf66125f23db75e';

export function assertReview(hash) {
  assert.equal(hash, reviewDigest, 'Interval review changed since registration');
}
