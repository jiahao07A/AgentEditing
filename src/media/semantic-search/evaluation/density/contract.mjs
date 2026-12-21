// The #9 run and Base assets are immutable inputs. Only the new sibling is writable.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DEFAULT_SAMPLING_CONFIG, samplingPresets } from '../../samplingConfig.ts';
import { captureIdentity, openRun, read, sha, version } from '../experiment.mjs';
import { childDir, implementation, verifyRoot } from '../integrity.mjs';

export const presets = ['balanced', 'fine'];
const indexes = {
  calibration: '376bea3824675bc6c0c27c9123651e1e6d1424ec0f296d79af4ba11298dccdbf',
  acceptance: 'e885c1bfeb2721d03aa6881b409bbee5a07ce57f93a37ef6667eab941719a773',
};
export function settings(preset) {
  assert(presets.includes(preset));
  return {...DEFAULT_SAMPLING_CONFIG, ...samplingPresets[preset], minimumScore: 0};
}
export function checked(path, hash) {
  assert.equal(sha(path), hash, 'Changed experiment input');
  return read(path);
}
export function reference(base, split) {
  return checked(join(base, 'run3', split+'-B', 'index.json'), indexes[split]);
}
export const sourceIdentity = () => captureIdentity(true);
export const queryCode = () => implementation(['./density/observe.mjs','./density/variants.mjs',
  './density/contract.mjs','./density/device.py'], true);
export function deviceProof() {
  const proof = JSON.parse(execFileSync(process.env.AE_DENSITY_PYTHON,
    ['-I', '-B', fileURLToPath(new URL('./device.py',import.meta.url)),String(process.pid)],
    {windowsHide:true, encoding:'utf8', timeout:10000}));
  assert.equal(proof.pid,process.pid);
  assert.deepEqual(proof.device,JSON.parse(process.env.AE_DENSITY_DEVICE));
  return proof;
}
export function verifyDevice(proof,device) {
  assert.deepEqual(proof.device,device);
  assert(Number.isSafeInteger(proof.pid) && proof.pid>0);
  assert.match(device.luid,/^[a-f0-9]{16}$/);
  assert.match(device.uuid,/^GPU-[a-f0-9-]{36}$/i);
  for (const field of ['running','committed']) {
    assert.deepEqual(Object.keys(proof[field]),[device.luid]);
    assert(Number.isFinite(proof[field][device.luid]) && proof[field][device.luid]>0);
  }
}
export const binding = () => ({
  index: sourceIdentity(),
  sources: implementation(['./density/contract.mjs', './density/observe.mjs', './density/variants.mjs',
    './density/supervise.py', './density/assess.mjs', './density/proofs.py', './temporal/span_review.py',
    './temporal/protocol.py', './temporal/windows.py', './qwen/gpu_budget.py', './qwen/isolation.py',
    './density/device.py','./density/probe.mjs','./input.mjs', './segments.mjs', './report.mjs', './coverage.mjs'],true),
});
export function locked(root) {
  const dir = childDir(root, 'calibration-report');
  const lock = checked(join(dir, 'lock.json'), process.env.AE_DENSITY_LOCK);
  const result = checked(join(dir, 'summary.json'), lock.summary);
  assert.equal(lock.version, version);
  assert.deepEqual(lock.binding, binding());
  assert.deepEqual(lock.choice, result.choice);
  assert.deepEqual(lock.binding, result.binding);
  assert.deepEqual(lock.device,result.device);
  if (process.env.AE_DENSITY_DEVICE)
    assert.deepEqual(lock.device,JSON.parse(process.env.AE_DENSITY_DEVICE),'Unregistered GPU');
  return lock.choice;
}
export function workspace(base, split, preset) {
  assert(['calibration', 'acceptance'].includes(split));
  const marker = checked(join(base, 'environment.json'),
    '95712c46a7f2ea9182a0c4182e8ba9cf963704d2c02f92407b0c094715c3f91e');
  openRun(base, 'run3');
  const root = verifyRoot(process.env.AE_DENSITY_ROOT, marker.input);
  assert.equal(resolve(process.env.AE_DENSITY_ROOT), root);
  assert(dirname(root) === dirname(realpathSync.native(base)) && root !== marker.root);
  assert.equal(read(join(root, 'session.json')).version, version);
  assert.equal(read(join(root, 'session.json')).root, root);
  const baseline = reference(base, split);
  assert.equal(sha(join(base, split+'-project.json')), baseline.projectHash);
  const freeze = checked(join(base, 'run3/calibration-report/lock.json'),
    '3241db381ab774f5b497603e2298a5d3166a12ba7ce203543ce5f81f5e8bc245');
  assert.equal(freeze.thresholds.B, .44);
  if (split === 'acceptance') {
    const selected = locked(root);
    if (preset) assert.equal(preset, selected.preset);
  }
  if (preset) assert(presets.includes(preset));
  return root;
}
export function verifyPolicy(base, split, preset, meta) {
  const b = reference(base, split);
  for (const key of ['group', 'contract', 'backend', 'weights', 'hw', 'ffmpeg', 'ffprobe', 'fps', 'browser'])
    assert.deepEqual(meta[key], b[key], 'B environment changed: '+key);
  assert.equal(process.version, b.implementation.node);
  assert.deepEqual(meta.implementation, sourceIdentity());
  assert.deepEqual(meta.config, settings(preset));
}
export function loadIndex(base, root, split, preset) {
  const dir = childDir(root, split+'-'+preset);
  const status = read(join(childDir(root,split+'-index-'+preset),'status.json'));
  assert.equal(status.status,'complete');
  const meta = checked(join(dir, 'index.json'),status.output);
  verifyDevice(meta.adapter,status.device);
  if (process.env.AE_DENSITY_DEVICE) assert.deepEqual(status.device,JSON.parse(process.env.AE_DENSITY_DEVICE));
  verifyPolicy(base, split, preset, meta);
  assert.equal(meta.version,version);
  assert.equal(meta.split,split);
  assert.equal(meta.projectHash,sha(join(base,split+'-project.json')));
  const before = reference(base,split);
  assert.deepEqual(meta.shots.map(s=>[s.id,s.sourceRevision,s.cuts]),
    before.shots.map(s=>[s.id,s.sourceRevision,s.cuts]));
  const records = checked(join(dir, 'vectors.json'), meta.vectorHash);
  assert.equal(records.length,meta.vectors);
  return {meta,records};
}
