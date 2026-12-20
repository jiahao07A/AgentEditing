import assert from 'node:assert/strict';
import { join } from 'node:path';
import { verifyRoot } from './integrity.mjs';
import { assertReview } from './review-version.mjs';
import { homedir, cpus, totalmem, release } from 'node:os';
import { mkdirSync, copyFileSync, constants, readFileSync, realpathSync } from 'node:fs';
import { modelPackDefinition } from '../../../../shared/model-packs/catalog.ts';
import { dataset, verifyModel, save, sha, version } from './experiment.mjs';

const [source, target, review] = process.argv.slice(2);
const input = realpathSync.native(source);
const output = verifyRoot(target, input, true);
assert(review, 'Provide the frozen #9 interval review');
assertReview(sha(review));
const projects = {};
const seen = new Set();
const manifest = join(input, 'rc01/manifest.json');
const sourceList = join(input, 'rc01/sources.json');
assert.equal(sha(manifest), version);
assert.equal(sha(sourceList), JSON.parse(readFileSync(manifest, 'utf8')).files['sources.json']);
const timing = join(input, '../timing.private.json');
const timingHash = JSON.parse(readFileSync(sourceList, 'utf8'))['../timing.private.json'];
assert.equal(sha(timing), timingHash);
const byId = new Map(JSON.parse(readFileSync(timing, 'utf8')).map((x) => [x.assetId, x]));
for (const split of ['calibration', 'acceptance']) {
  const { assets, queries, fps } = dataset(input, output, split);
  for (const a of assets) {
    assert.equal(sha(a.src), a.sourceRevision);
    assert(!seen.has(a.sourceRevision));
    seen.add(a.sourceRevision);
    const source = byId.get(a.id);
    assert.equal(source.sourceRevision, a.sourceRevision);
    assert.equal(source.pts.length, a.frames);
    assert.equal(source.fps, a.sourceFps);
  }
  assert.equal(assets.length, 60);
  assert.equal(queries.length, 40);
  projects[split] = { version, split, assets, queries, fps };
}
const from = join(homedir(), '.agentediting/asr-models');
const cache = join(output, 'models');
const contracts = [];
for (const g of ['A', 'C']) {
  const pack = modelPackDefinition(g === 'A' ? 'visual-semantics-lite' : 'visual-semantics-large');
  verifyModel(from, g);
  mkdirSync(join(cache, pack.modelId, 'onnx'), { recursive: true });
  for (const f of pack.files) {
    const file = join(pack.modelId, f.path);
    copyFileSync(join(from, file), join(cache, file), constants.COPYFILE_EXCL);
  }
  contracts.push(verifyModel(cache, g));
}
copyFileSync(review, join(output, 'window-review.json'), constants.COPYFILE_EXCL);
assertReview(sha(join(output, 'window-review.json')));
const files = {};
for (const [split, project] of Object.entries(projects)) {
  const file = join(output, split + '-project.json');
  save(file, project);
  files[split] = sha(file);
}
save(join(output, 'environment.json'), {
  version,
  root: output,
  input,
  projects: files,
  timingHash,
  contracts,
  node: process.version,
  os: release(),
  cpu: cpus()[0].model,
  ram: totalmem(),
});
console.log('Verified', seen.size, 'isolated sources and both complete model packs');
