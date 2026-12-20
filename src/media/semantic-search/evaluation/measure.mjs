// Measure a cold model for each question. A/B or C/D share only the cold text
// embedding; each index gets three independent warm encodes and full searches.
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { collectAttempt } from './attempt.mjs';
import { childDir, warmResult } from './integrity.mjs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { scopedAssets, visualSegments } from '../segmentQuery.ts';
import {
  openRun,
  validateIndex,
  nativeEncoder,
  read,
  readLock,
  save,
  sha,
  verifyModel,
  version,
} from './experiment.mjs';

const [output, split, attempt, model, number] = process.argv.slice(2);
const root = openRun(output, attempt);
assert(['calibration', 'acceptance'].includes(split) && /^run\d+$/.test(attempt));
const projectFile = join(output, split + '-project.json');
const { assets, queries, fps, version: current } = read(projectFile);
assert.equal(current, version);
const lock = split === 'acceptance' ? readLock(root) : null;
const dir = childDir(root, split + '-queries', !model);
const cache = join(output, 'models');
const file = (m, n) => join(dir, m + '-' + n);
function load(group) {
  const source = childDir(root, split + '-' + group);
  const meta = read(join(source, 'index.json'));
  validateIndex(group, meta, lock);
  assert.equal(meta.version, version);
  assert.equal(meta.split, split);
  assert.equal(meta.group, group);
  assert.equal(meta.projectHash, sha(projectFile));
  const vectors = join(source, 'vectors.json');
  assert.equal(meta.vectorHash, sha(vectors));
  return { meta, records: read(vectors) };
}
if (!model) {
  const hashes = {};
  for (const pair of ['AB', 'CD']) {
    const [a, b] = [...pair].map(load);
    hashes[pair] = { [pair[0]]: a.meta.vectorHash, [pair[1]]: b.meta.vectorHash };
    assert.equal(a.meta.contract.id, verifyModel(cache, pair[0]).id);
    assert.equal(a.meta.contract.id, b.meta.contract.id);
    assert(!a.meta.config.enhanced && b.meta.config.enhanced);
  }
  for (const [a, b] of ['AC', 'BD']) {
    assert.deepEqual(load(a).meta.shots, load(b).meta.shots, 'Sampling plans differ');
  }
  for (const pair of ['AB', 'CD']) {
    for (let n = 0; n < queries.length; n++) {
      const identity = {
        id: queries[n].id,
        split,
        model: pair,
        version,
        attempt,
        vectors: hashes[pair],
        project: sha(projectFile),
        lock: lock ? sha(join(root, 'calibration-report/lock.json')) : null,
      };
      const result = collectAttempt(file(pair, n), identity, () =>
        spawnSync(
          process.execPath,
          ['--import', 'tsx', fileURLToPath(import.meta.url), output, split, attempt, pair, String(n)],
          { windowsHide: true, timeout: 120000, encoding: 'utf8' },
        ),
      );
      if ((n + 1) % 5 === 0 || !n) console.log(split, pair, n + 1, Math.round(result.textColdMs));
    }
  }
} else {
  assert(['AB', 'CD'].includes(model) && /^(0|[1-9][0-9]*)$/.test(number));
  const journal = join(childDir(dir, model + '-' + number), 'observations');
  mkdirSync(journal);
  const { text } = queries[Number(number)];
  const sets = Object.fromEntries([...model].map((g) => [g, load(g)]));
  const request = { action: 'embed-text', text };
  const encoder = await nativeEncoder(cache, sets[model[0]].meta.contract);
  const results = {};
  function search(group, vector) {
    const { records, meta } = sets[group];
    const scope = { fps, folders: [], usedAssetIds: new Set() };
    const selected = scopedAssets(assets, scope, { mode: 'visual', range: 'project' });
    const config = { ...meta.config, minimumScore: lock?.thresholds[group] ?? 0 };
    return visualSegments(records, vector, selected, fps, 0, undefined, config);
  }
  const now = () => performance.now();
  const start = now();
  let step = 'primary',
    stepStart = start;
  try {
    const vector = await encoder(request);
    const textColdMs = now() - start;
    save(join(journal, 'encoded.json'), { vector, textColdMs });
    const order = Number(number) % 2 ? [...model].reverse() : [...model];
    for (const g of order) {
      const begin = now();
      const hits = search(g, vector);
      results[g] = {
        status: 'ok',
        coldMs: textColdMs + (now() - begin),
        hits,
        vectorHash: sets[g].meta.vectorHash,
      };
      save(join(journal, g + '.json'), results[g]);
    }
    for (let j = 0; j < 3; j++) {
      for (const g of order) {
        step = g + j;
        const begin = (stepStart = now());
        const warmVector = await encoder(request);
        const encoded = now();
        const hits = search(g, warmVector);
        const end = now();
        save(join(journal, step + '.json'), warmResult(results[g].hits, hits, end - begin, encoded - begin));
      }
    }
    save(join(journal, 'resource.json'), { peakMemoryBytes: process.resourceUsage().maxRSS * 1024 });
  } catch (error) {
    save(join(journal, 'error.json'), {
      step,
      status: 'error',
      elapsedMs: now() - stepStart,
      reason: String(error),
    });
    throw error;
  }
}
