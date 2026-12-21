import { WatchInventory } from '../server/directory-watch-inventory.ts';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { DirectoryWatchProgressEvent, DirectoryWatchPolicy } from '../shared/directory-import.ts';
import { DirectoryWatchSession } from '../server/directory-watch.ts';
import { createHarness, ROOT, UPLOADS, entry, imported, waitForCondition } from './directory-watch.verify-fixtures.ts';

const policy: DirectoryWatchPolicy = {
  baseline: [], label: 'Inbox', kinds: ['video'], query: '', copy: false, maxBytes: 0,
};

function session(h: ReturnType<typeof createHarness>, progress: DirectoryWatchProgressEvent[] = []) {
  return new DirectoryWatchSession({
    watchId: 'inbox', projectId: 'project', root: ROOT, pinnedUploadDirectory: UPLOADS,
    policy, existingContentHashes: [], onProgress: event => progress.push(event),
    onImported(event) { h.events.push(event); return true; },
  }, h.dependencies);
}

{
  let attempts = 0;
  const h = createHarness(async req => {
    attempts++;
    req.reportError?.(new Error('private file path'));
    return { status: 'retry', retryImmediately: false };
  });
  const progress: DirectoryWatchProgressEvent[] = [];
  const watch = session(h, progress);
  await watch.start();
  await watch.activate();
  h.tree.set(ROOT, [entry('bad.mp4')]);
  h.fireWatch();
  await waitForCondition(() => attempts > 0);
  assert.equal(progress.at(-1)?.failedFiles, 1);
  assert.match(progress.at(-1)?.error ?? '', /bad\.mp4.*读取或处理失败/);
  assert.doesNotMatch(JSON.stringify(progress), /private file path/);
  for (let i = 0; i < 80 && attempts < 3; i++) await delay(100);
  assert.equal(attempts, 3, 'two bounded retries without another filesystem event');
  h.fireWatch();
  await delay(50);
  assert.equal(attempts, 3, 'exhausted failures wait for manual retry');
  await watch.activate();
  assert.equal(attempts, 4, 'manual retry');
  await watch.stop();
  await delay(1100);
  assert.equal(attempts, 4, 'stop cancels delayed retries');
}

{
  let calls = 0;
  const h = createHarness(async req => {
    calls++;
    const result = imported({ ...req, knownFingerprint: undefined });
    assert.equal(result.status, 'imported');
    return { ...result, prepared: { ...result.prepared, file: {
      ...result.prepared.file, contentHash: String(calls).repeat(64),
    } } };
  });
  const watch = session(h);
  h.tree.set(ROOT, [entry('between.mp4')]);
  const result = await watch.start();
  assert.equal(result.files.length, 1, 'empty scan still catches additions before activation');
  const id = result.files[0].importId;
  await watch.acknowledge(id, 'reserved');
  await watch.acknowledge(id, 'rejected');
  await watch.activate();
  await watch.activate();
  assert.equal(h.events.length, 1, 'rejected identity can be republished');
  const next = h.events[0].file.importId;
  await watch.acknowledge(next, 'reserved');
  await watch.acknowledge(next, 'accepted');
  await watch.activate();
  assert.equal(calls, 2, 'accepted path is ignored on in-place rewrites');
  h.tree.set(ROOT, []);
  await watch.activate();
  h.tree.set(ROOT, [entry('between.mp4')]);
  await watch.activate();
  assert.equal(calls, 3, 'deletion and recreation is a new file');
  await watch.stop();
}

console.log('directory watch recovery, lifecycle and added-only checks passed');

{
  const inventory = new WatchInventory(ROOT, [], policy);
  const candidate = { path: ROOT + '/old.mp4', name: 'old.mp4' };
  const identity = { path: candidate.path, hash: 'a'.repeat(64), fingerprint: { size: 100, mtimeMs: 20, ino: 123 } };
  inventory.reserve('old', identity);
  inventory.plan([], false);
  assert.equal(inventory.plan([candidate], false).candidates.length, 1);
  inventory.settle('old', true);
  assert.equal(inventory.plan([candidate], false).candidates.length, 1, 'late acceptance cannot consume a replacement');
}

for (const accepted of [false, true]) {
  const inventory = new WatchInventory(ROOT, [], policy);
  const a = { path: ROOT + '/a.mp4', name: 'a.mp4' };
  const b = { path: ROOT + '/b.mp4', name: 'b.mp4' };
  const fingerprint = { size: 200, mtimeMs: 42, ino: 456 };
  const hash = 'b'.repeat(64);
  inventory.fail(a.path, 'temporary');
  inventory.reserve('b', { path: b.path, hash, fingerprint });
  inventory.remember(a.path, fingerprint, hash);
  let wakeups = 0;
  inventory.schedule(() => wakeups++);
  await delay(1050);
  assert.equal(wakeups, 0, 'a provisional duplicate suspends the retry clock');
  assert.equal(inventory.plan([a,b], false).candidates.length, 0);
  inventory.settle('b', accepted);
  inventory.schedule(() => wakeups++);
  await waitForCondition(() => wakeups > 0);
  const plan = inventory.plan([a,b], false);
  assert.ok(plan.candidates.includes(a));
  assert.equal(plan.hashes.has(hash), accepted);
  inventory.clearTimer();
}

// A single replacement notification is sufficient even if its metadata is
// briefly inaccessible. Both the initial snapshot and accepted files recover.
for (const baseline of [true, false]) {
  const h = createHarness();
  const statuses: DirectoryWatchProgressEvent[] = [];
  h.tree.set(ROOT, [entry('same.mp4')]);
  let instance = 'first', unavailable = false;
  const watch = new DirectoryWatchSession({
    watchId: 'identity', projectId: 'project', root: ROOT, pinnedUploadDirectory: UPLOADS,
    policy: { ...policy, baseline: baseline ? ['same.mp4'] : [] }, existingContentHashes: [],
    onProgress: event => statuses.push(event), onImported: event => { h.events.push(event); return true; },
  }, {
    ...h.dependencies,
    readIdentity: async () => {
      if (unavailable) {
        unavailable = false;
        throw Object.assign(new Error('private path'), { code: 'EACCES' });
      }
      return instance;
    },
  });
  try {
    const initial = await watch.start();
    for (const file of initial.files) {
      await watch.acknowledge(file.importId, 'reserved');
      await watch.acknowledge(file.importId, 'accepted');
    }
    await watch.activate();
    instance = 'replacement';
    unavailable = true;
    h.fireWatch();
    await waitForCondition(() => !unavailable);
    assert.equal(statuses.at(-1)?.failedFiles, 1);
    assert.match(statuses.at(-1)?.error ?? '', /same.mp4.*标识/);
    for (let i = 0; i < 50 && !h.events.length; i++) await delay(50);
    assert.equal(h.events.length, 1, 'retry metadata read without another change notification');
    assert.equal(statuses.at(-1)?.failedFiles, 0);
  } finally { await watch.stop(); }
}
