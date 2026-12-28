import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addSource, checkBins, emptyBins, type SharedBins } from '../shared/shared-bins.ts';

const root = await mkdtemp(join(tmpdir(), 'agentediting-shared-'));
process.env.OPENCHATCUT_DATA_DIR = root;
process.env.OPENCHATCUT_DEV_PROFILE_ID = crypto.randomUUID();
const { sharedBinsRequest, assertNotShared } = await import('./shared-bins.ts');
const { closeSqliteProjectStore } = await import('./storage/sqlite-store.ts');
const { queueStorageRelocation, runPendingStorageRelocation } = await import('./storage-relocation.ts');
const { writeDataDirPointer } = await import('./data-dir.ts');
const { enqueueUploadMutation, uploadDir } = await import('./media-dir.ts');
const { dynamicToolResult } = await import('./codex/turn-manager.ts');
const codexResult = dynamicToolResult({
  requestId: 'run', callId: 'call', success: true,
  result: { __images: [{ base64: 'YWJj' }], note: '对照试放', review: 'proof-1', next: 'edit_item' },
});
const content = codexResult.contentItems as {type:string; text?:string}[];
assert.equal(content[0]?.type, 'inputImage');
assert.match(content[1]!.text!, /"review":"proof-1"/);
assert.match(content[1]!.text!, /edit_item/);
assert.doesNotMatch(content[1]!.text!, /YWJj/);
const dir = uploadDir();
assert.equal(dir, join(root, 'media', 'uploads'));
await mkdir(dir, { recursive: true });
const name = 'test.mp4';
const asset = { id: 'a', kind: 'video' as const, src: '/media/uploads/' + name, name: '测试', durationInFrames: 360 };
const read = async () => (await sharedBinsRequest({ action: 'read' })) as SharedBins;
const save = async (bins: SharedBins) => (await sharedBinsRequest({ action: 'save', bins })) as SharedBins;
try {
  const bins = await read();
  assert.deepEqual(bins, emptyBins());
  // This material has a project-only license. It never had a shared catalog entry.
  const home = join(root, 'test-home');
  const old = join(root, 'old-uploads');
  const intermediate = join(root, 'first-move');
  const local = 'project only.mp4';
  const localSrc = '/media/uploads/project%20only.mp4?revision=1';
  await mkdir(old);
  await writeDataDirPointer(root, home);
  await writeFile(join(old, local), 'original');
  const prior = await stat(join(old, local), { bigint: true });
  const originalStamp = [prior.dev, prior.ino, prior.size, prior.mtimeNs].join('-');
  const changed = 'changed-before-move.mp4';
  const changedSrc = '/media/uploads/' + changed;
  await writeFile(join(old, changed), 'original');
  const oldInfo = await stat(join(old, changed), { bigint: true });
  const replacedStamp = [oldInfo.dev, oldInfo.ino, oldInfo.size, oldInfo.mtimeNs].join('-');
  await rename(join(old, changed), join(root, 'unmodified.mp4'));
  await writeFile(join(old, changed), 'replaced');
  const changedInfo = await stat(join(old, changed), { bigint: true });
  const newStamp = [changedInfo.dev, changedInfo.ino, changedInfo.size, changedInfo.mtimeNs].join('-');
  closeSqliteProjectStore();
  for (const [from, to] of [[old, intermediate], [intermediate, dir]] as const) {
    await queueStorageRelocation({ version: 1, id: crypto.randomUUID(), source: root, destination: root,
      sourceMedia: from, destinationMedia: to, dataDir: root, previousDataDir: root, state: 'queued' }, home);
    await runPendingStorageRelocation(join(root, 'migration.env'), home);
  }
  const inspectLocal = async () => {
    const result = await sharedBinsRequest({ action: 'inspect', srcs: [localSrc] }) as Record<string, { stamp: string }>;
    return result[localSrc]!.stamp;
  };
  assert.equal(await inspectLocal(), originalStamp, 'two media-only moves preserve the project license');
  const identified = await sharedBinsRequest({ action: 'identify', src: localSrc }) as { stamp: string };
  assert.equal(identified.stamp, originalStamp, 'export and inspection use the same source');
  const replacement = await sharedBinsRequest({ action: 'identify', src: changedSrc }) as { stamp: string };
  assert.equal(replacement.stamp, newStamp, 'migration retains the replacement identity');
  assert.notEqual(replacement.stamp, replacedStamp, 'same-name, same-size replacements cannot inherit a license');
  await writeFile(join(dir, local), 'new local version');
  assert.notEqual(await inspectLocal(), originalStamp, 'replacing the migrated file invalidates its license');
  addSource(bins, asset, 30, undefined, { inSec: 1, outSec: 4 });
  addSource(bins, asset, 30, undefined, { inSec: 6, outSec: 9 });
  assert.equal(bins.sources.length, 1);
  await assert.rejects(save(bins), /离线/);
  await writeFile(join(dir, name), 'fixture');
  await assertNotShared(name);
  const next = await save(bins);
  await assert.rejects(
    enqueueUploadMutation(name, () => assertNotShared(name)),
    /仍在使用/,
  );
  if (process.platform === 'win32') {
    await assert.rejects(assertNotShared(name.toUpperCase()), /仍在使用/);
    const order: string[] = [];
    await Promise.all([
      enqueueUploadMutation(name, async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push('registered');
      }),
      enqueueUploadMutation(name.toUpperCase(), async () => { order.push('checked'); }),
    ]);
    assert.deepEqual(order, ['registered', 'checked']);
  }
  await assert.rejects(save(bins), /刷新/);
  next.selects.forEach((s) => (s.archived = true));
  await save(next);
  await assert.rejects(assertNotShared(name), /仍在使用/);
  const sharedProxy = await read();
  const derivative = { ...asset, id: 'derived', src: '/media/uploads/shared-camera.alpha.webm' };
  await writeFile(join(dir, 'shared-camera.alpha.webm'), 'derivative');
  addSource(sharedProxy, derivative, 30);
  const withProxy = await save(sharedProxy);
  await assert.rejects(assertNotShared('shared-camera.mov'), /仍在使用/);
  await assertNotShared('shared-camera.png');
  closeSqliteProjectStore();
  assert.deepEqual(await read(), JSON.parse(JSON.stringify(withProxy)));
  const stale = await read();
  stale.sources[0]!.asset.src = '/media/uploads/changed.mp4';
  await assert.rejects(save(stale), /版本不可覆盖/);
  const cycle = await read();
  cycle.folders = [
    { id: 'parent', parentId: 'child', name: '上' },
    { id: 'child', parentId: 'parent', name: '下' },
  ];
  assert.throws(() => checkBins(cycle), /下级目录/);
  const duplicate = await read();
  const file = 'new.mp4';
  await writeFile(join(dir, file), 'different');
  addSource(duplicate, { ...asset, id: 'b', src: '/media/uploads/' + file }, 30);
  const concurrent = await Promise.allSettled([save(duplicate), save(structuredClone(duplicate))]);
  assert.equal(concurrent.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal((await read()).sources.length, 3);
  const current = await read();
  current.selects[0]!.archived = false;
  assert.equal((await save(current)).selects[0]!.archived, false);
  console.log(
    'PASS shared catalog: stale writer, same names, archive, reopen, offline, cleanup and concurrent registration',
  );
} finally {
  closeSqliteProjectStore();
}
