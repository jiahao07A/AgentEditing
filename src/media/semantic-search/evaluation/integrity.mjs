import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  realpathSync,
  existsSync,
  readdirSync,
  readFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, relative, sep, isAbsolute, dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readDataDirPointer, expandDataDir } from '../../../../server/data-dir.ts';

const repo = realpathSync(resolve(import.meta.dirname, '../../../..'));
export const digest = (data) => createHash('sha256').update(data).digest('hex');
const inside = (base, target) => {
  const diff = relative(base, target);
  return !isAbsolute(diff) && diff !== '..' && !diff.startsWith('..' + sep);
};
export function verifyRoot(output, input, empty = false) {
  const root = realpathSync.native(output);
  const home = homedir();
  const config = process.env.OPENCHATCUT_DATA_DIR;
  const library = readDataDirPointer(home);
  const fromEnv = config && expandDataDir(config, home);
  if (config && !fromEnv) throw Error('Invalid storage environment');
  const protectedRoots = [repo, resolve(home, '.agentediting'), dirname(realpathSync(input)), library, fromEnv];
  for (const dir of protectedRoots.filter(Boolean)) {
    const physical = existsSync(dir) ? realpathSync.native(dir) : resolve(dir);
    assert(!inside(physical, root) && !inside(root, physical), 'Experiment overlaps protected directory');
  }
  if (empty) assert.equal(readdirSync(root).length, 0, 'Expected a new empty experiment directory');
  return root;
}

// Every writable subdirectory is newly created or a previously verified, real directory.
export function childDir(root, name, create = false) {
  assert(/^[a-zA-Z0-9_-]+$/.test(name));
  const path = join(root, name);
  if (create && !existsSync(path)) mkdirSync(path);
  assert(
    lstatSync(path).isDirectory() && relative(path, realpathSync.native(path)) === '',
    'Unexpected experiment directory link',
  );
  return path;
}

export function comparePolicy(expected, actual) {
  assert.deepEqual(actual, expected, 'Frozen experiment configuration drift');
}
export function implementation(files, normalizeSource = false) {
  const hash = createHash('sha256');
  for (const f of files) {
    const raw = readFileSync(new URL(f, import.meta.url));
    hash.update(f).update(digest(normalizeSource ? raw.toString('utf8').replaceAll('\r\n','\n') : raw));
  }
  return hash.digest('hex');
}

export function observedPoint(timestampUs, pts) {
  assert(Number.isSafeInteger(timestampUs) && timestampUs >= 0, 'unverified video timestamp');
  const measured = timestampUs / 1000;
  let left = 0,
    right = pts.length;
  while (left < right) {
    const mid = (left + right) >> 1;
    if (pts[mid] < measured) left = mid + 1;
    else right = mid;
  }
  const frameIndex =
    left > 0 && (left === pts.length || measured - pts[left - 1] <= pts[left] - measured) ? left - 1 : left;
  const actualMs = pts[frameIndex];
  // Source timing is a nearest-ms manifest. Refuse unmapped frames.
  assert(Math.abs(actualMs - measured) <= 0.501, 'unverified frame outside source timing');
  return { timestampUs, frameIndex, actualMs };
}

export function warmResult(primary, hits, firstMs, encodeMs) {
  const order = (rows) => rows.map((h) => [h.assetId, h.sampleTime]);
  return {
    status: 'ok',
    firstMs,
    encodeMs,
    sameOrder: isDeepStrictEqual(order(primary), order(hits)),
    identical: isDeepStrictEqual(primary, hits),
    hits,
  };
}
export function assertComplete(observation) {
  assert(
    observation?.status === 'ok' &&
      Array.isArray(observation.hits) &&
      observation.warm?.length === 3 &&
      observation.warm.every((w) => w.status === 'ok' && Array.isArray(w.hits)),
    'incomplete query attempt',
  );
  for (const w of observation.warm)
    assert.deepEqual(w, warmResult(observation.hits, w.hits, w.firstMs, w.encodeMs));
}

export function reportStage(root, split, verify) {
  assert(['calibration', 'acceptance'].includes(split));
  const name = split + '-report';
  const target = join(root, name);
  if (verify) return { dir: childDir(root, name), publish: () => {} };
  assert(!existsSync(target), 'Report already published for this run');
  const dir = mkdtempSync(join(root, name + '-pending-'));
  return { dir, publish: () => renameSync(dir, target) };
}

export function publishFile(file, data) {
  const tmp = file + '.pending-' + crypto.randomUUID();
  writeFileSync(tmp, data, { flag: 'wx', flush: true });
  assert(!existsSync(file), 'Refusing to replace a published file');
  renameSync(tmp, file);
}
