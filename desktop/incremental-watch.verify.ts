import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  isDirectoryImportEvent, isDirectoryWatchPolicy, isDirectoryWatchStartResult,
  type DirectoryImportEvent, type DirectoryWatchPolicy,
} from '../shared/directory-import.ts';

// Assign a private media directory before the runtime-profile module is loaded.
const work = await mkdtemp(join(tmpdir(), 'agentediting-watch-'));
process.env.OPENCHATCUT_DEV_PROFILE_ID = randomUUID();
process.env.OPENCHATCUT_DATA_DIR = work;
const { DirectoryWatchSession } = await import('../server/directory-watch.ts');
const { canonicalCurrentUploadDirectory } = await import('../server/directory-watch-import.ts');
const { resolveUploadFile } = await import('../server/media-dir.ts');
const uploads = await canonicalCurrentUploadDirectory();
assert.equal(uploads, await realpath(join(work, 'media', 'uploads')));

for (const copy of [false, true]) {
  const root = join(await realpath(work), copy ? '复制' : '引用');
  const nested = join(root, '子目录');
  await mkdir(nested, { recursive: true });
  const svg = (id: string) => '<svg xmlns="http://www.w3.org/2000/svg"><title>' + id + '</title></svg>';
  const initial = ['已选.svg', '未选.svg'];
  for (const name of initial) await writeFile(join(root, name), svg(name));
  const policy: DirectoryWatchPolicy = {
    baseline: initial, kinds: ['svg'], query: '选', label: '素材', maxBytes: 256, copy,
  };
  assert.ok(isDirectoryWatchPolicy(policy));
  assert.ok(!isDirectoryWatchPolicy({ ...policy, baseline: ['../private'] }));
  assert.ok(!isDirectoryWatchPolicy({ ...policy, kinds: ['constructor'] }));
  await writeFile(join(nested, '筛选.svg'), svg('during import'));
  await writeFile(join(root, '筛选.jpg'), 'excluded by type');
  await writeFile(join(root, '筛选过大.svg'), svg('x'.repeat(512)));
  await writeFile(join(root, '筛选空.svg'), '');
  await writeFile(join(root, '其他.svg'), svg('not matched'));
  const events: DirectoryImportEvent[] = [];
  const session = new DirectoryWatchSession({
    root, watchId: randomUUID(), projectId: 'test', pinnedUploadDirectory: uploads,
    policy, existingContentHashes: [],
    onImported(event) { events.push(event); return true; },
  });
  try {
    const start = await session.start();
    assert.ok(isDirectoryWatchStartResult(start));
    assert.deepEqual(start.files.map(f => f.name), ['筛选.svg']);
    const first = start.files[0];
    assert.deepEqual(first.folders, ['子目录']);
    assert.equal(resolveUploadFile(first.storedName), copy
      ? join(uploads, first.storedName) : join(nested, first.name));
    assert.equal(await readFile(resolveUploadFile(first.storedName)!, 'utf8'), svg('during import'));
    await session.acknowledge(first.importId, 'reserved');
    await session.acknowledge(first.importId, 'accepted');
    await session.activate();
    await writeFile(join(root, '新增选中.svg'), svg('fresh'));
    for (let attempt = 0; !events.length && attempt < 100; attempt++) await delay(50);
    assert.equal(events.length, 1);
    assert.ok(isDirectoryImportEvent(events[0]));
    assert.equal(events[0].file.name, '新增选中.svg');
    await session.acknowledge(events[0].file.importId, 'reserved');
    await session.acknowledge(events[0].file.importId, 'accepted');
    await writeFile(join(root, '选重复.svg'), svg('fresh'));
    await session.activate();
    assert.equal(events.length, 1, 'existing content is never published twice');
    await writeFile(join(root, '新增选中.svg'), svg('edited in place'));
    await session.activate();
    assert.equal(events.length, 1, 'in-place edits do not create a second asset');
    await writeFile(join(root, 'staging.tmp'), svg('replacement'));
    await rename(join(root, 'staging.tmp'), join(root, '新增选中.svg'));
    await session.activate();
    assert.equal(events.length, 2, 'replacement without an empty scan is new');
    await session.acknowledge(events[1].file.importId, 'reserved');
    await session.acknowledge(events[1].file.importId, 'accepted');
  } finally {
    await session.stop();
  }
  await writeFile(join(root, '停止后选.svg'), svg('after stop'));
  await delay(350);
  assert.equal(events.length, 2);
  assert.deepEqual(await readdir(nested), ['筛选.svg']);
  for (const name of initial) assert.equal(await readFile(join(root, name), 'utf8'), svg(name));
}
console.log('incremental watch verified with real directories, reference, copy, filters, dedup and stop');
