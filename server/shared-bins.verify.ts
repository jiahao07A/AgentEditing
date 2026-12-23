import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addSource, checkBins, emptyBins, type SharedBins } from '../shared/shared-bins.ts';

const root = await mkdtemp(join(tmpdir(), 'agentediting-shared-'));
process.env.OPENCHATCUT_DATA_DIR = root;
process.env.OPENCHATCUT_DEV_PROFILE_ID = crypto.randomUUID();
const { sharedBinsRequest, assertNotShared } = await import('./shared-bins.ts');
const { closeSqliteProjectStore } = await import('./storage/sqlite-store.ts');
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
  const archived = await save(next);
  await assert.rejects(assertNotShared(name), /仍在使用/);
  closeSqliteProjectStore();
  assert.deepEqual(await read(), JSON.parse(JSON.stringify(archived)));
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
  assert.equal((await read()).sources.length, 2);
  const current = await read();
  current.selects[0]!.archived = false;
  assert.equal((await save(current)).selects[0]!.archived, false);
  console.log(
    'PASS shared catalog: stale writer, same names, archive, reopen, offline, cleanup and concurrent registration',
  );
} finally {
  closeSqliteProjectStore();
}
