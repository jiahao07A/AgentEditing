import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { assertComplete, childDir } from './integrity.mjs';
import { read, save } from './experiment.mjs';

// Directory creation is the exclusive attempt reservation. Only the parent
// commits success, after the child exits and all checkpoints agree.
export function readAttempt(dir, identity) {
  assert(
    !existsSync(join(dir, 'failure.json')) && existsSync(join(dir, 'complete.json')),
    'Incomplete attempt. Preserve it and use a fresh run number.',
  );
  const receipt = read(join(dir, 'complete.json'));
  assert.deepEqual(receipt, identity);
  const journal = childDir(dir, 'observations');
  const { vector, textColdMs } = read(join(journal, 'encoded.json'));
  const results = {};
  for (const g of identity.model) {
    const first = read(join(journal, g + '.json'));
    const warm = [0, 1, 2].map((i) => read(join(journal, g + i + '.json')));
    results[g] = { ...first, warm };
    assert.equal(first.vectorHash, identity.vectors[g]);
    assertComplete(results[g]);
  }
  return { ...identity, results, vector, textColdMs, ...read(join(journal, 'resource.json')) };
}

export function collectAttempt(dir, identity, start) {
  if (existsSync(dir)) return readAttempt(dir, identity);
  mkdirSync(dir);
  save(join(dir, 'start.json'), identity);
  const begin = performance.now();
  try {
    const child = start();
    if (child.status !== 0) {
      const status = child.error?.code === 'ETIMEDOUT' ? 'timeout' : 'error';
      save(join(dir, 'failure.json'), { status, code: child.status, elapsedMs: performance.now() - begin });
      throw Error(child.stderr || child.error || 'Query process failed');
    }
    save(join(dir, 'complete.json'), identity);
    return readAttempt(dir, identity);
  } catch (error) {
    if (!existsSync(join(dir, 'failure.json')))
      save(join(dir, 'failure.json'), { status: 'error', elapsedMs: performance.now() - begin });
    throw error;
  }
}
