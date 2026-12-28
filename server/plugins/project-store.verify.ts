import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './project-store-merge.verify';
import {
  atomicWriteFile,
  type AtomicWriteOperations,
} from './project-store-durable';

function recordingAtomicOperations(events: string[], failRename = false): AtomicWriteOperations {
  return {
    open: async (_path, flags) => flags === 'wx'
      ? {
          writeFile: async () => { events.push('write'); },
          sync: async () => { events.push('file-sync'); },
          close: async () => { events.push('file-close'); },
        }
      : {
          sync: async () => { events.push('directory-sync'); },
          close: async () => { events.push('directory-close'); },
        },
    rename: async () => {
      events.push('rename');
      if (failRename) throw new Error('rename failed');
    },
    rm: async (path) => { events.push(`remove:${path}`); },
  };
}

async function verifyAtomicWriteOrdering(): Promise<void> {
  const events: string[] = [];
  await atomicWriteFile('/virtual/store/entry.json', '{}', {
    operations: recordingAtomicOperations(events),
  });
  assert.ok(events.indexOf('file-sync') < events.indexOf('rename'), 'file sync must precede rename');
  assert.ok(events.indexOf('directory-sync') > events.indexOf('rename'), 'directory sync must follow rename');

  const failedEvents: string[] = [];
  await assert.rejects(atomicWriteFile('/virtual/store/failed.json', '{}', {
    operations: recordingAtomicOperations(failedEvents, true),
  }), /rename failed/);
  assert.ok(failedEvents.some((event) => event.startsWith('remove:/virtual/store/failed.json.')));
}

async function verifyCorruptEntryIsolation(root: string): Promise<void> {
  // os.homedir() resolves from USERPROFILE on Windows and HOME elsewhere, and
  // runtime-profile routes the store through it; redirect both so the test root
  // is honored on every platform.
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  try {
    const storeDir = join(root, '.agentediting', 'project-store-v1');
    await mkdir(storeDir, { recursive: true });
    await writeFile(join(storeDir, '.ready'), '1\n');
    await writeFile(join(storeDir, `${encodeURIComponent('project:healthy')}.json`), JSON.stringify({ healthy: true }));
    await writeFile(join(storeDir, `${encodeURIComponent('project:broken')}.json`), '{');
    // Dynamic import is intentional: project-store captures the resolved store root at module evaluation.
    const { readStore } = await import('./project-store.ts');
    await assert.rejects(readStore(), /unreadable legacy record/);
    assert.equal(await readFile(join(storeDir, `${encodeURIComponent('project:broken')}.json`), 'utf8'), '{',
      'failed automatic migration must leave the original bytes untouched');
    await writeFile(join(storeDir, `${encodeURIComponent('project:broken')}.json`), JSON.stringify({ recovered: true }));
    const store = await readStore();
    assert.deepEqual(store.entries['project:healthy'], { healthy: true });
    assert.deepEqual(store.entries['project:broken'], { recovered: true });
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function verifyConcurrentProjectIndexUpdates(): Promise<void> {
  const { getStoredEntry, setStoredEntry } = await import('./project-store.ts');
  const first = { id: 'race-first', name: 'Race first', updatedAt: 1 };
  const second = { id: 'race-second', name: 'Race second', updatedAt: 1 };
  await setStoredEntry(`project:${first.id}`, { id: first.id });
  await setStoredEntry(`project:${second.id}`, { id: second.id });
  await Promise.all([
    setStoredEntry('projects', [first]),
    setStoredEntry('projects', [second]),
  ]);
  const stored = await getStoredEntry('projects');
  assert.equal(stored.found, true);
  const ids = new Set((stored.value as Array<{ id: string }>).map((item) => item.id));
  assert.deepEqual(ids, new Set([first.id, second.id]));
  const key = 'external-proposal:race-first';
  const draft = { sessionId: 'first', status: 'drafting' };
  const other = { sessionId: 'other', status: 'drafting' };
  await setStoredEntry(key, draft);
  await assert.rejects(setStoredEntry(key, other), /active draft/);
  const pending = { ...draft, status: 'awaiting_review' };
  await setStoredEntry(key, pending);
  await assert.rejects(setStoredEntry(key, { ...other, status: 'cancelled' }), /active draft/);
  assert.deepEqual((await getStoredEntry(key)).value, pending);
  await setStoredEntry(key, { ...pending, status: 'rejected' });
  for (const status of ['drafting', 'awaiting_review', 'applied', 'cancelled']) {
    await assert.rejects(setStoredEntry(key, { ...pending, status }), /already finished/);
  }
  assert.deepEqual((await getStoredEntry(key)).value, { ...pending, status: 'rejected' });
  await setStoredEntry(key, other);
  assert.deepEqual((await getStoredEntry(key)).value, other);
  const { withSerializedProjectStore } = await import('./project-store.ts');
  const { renewedProjectEditOwnership, projectEditOwnershipKey } =
    await import('../external-agent/project-edit-ownership-codec.ts');
  const { executeProjectStoreRequest } = await import('../project-store-transport.ts');
  const browserOwner = { ownerId: 'browser-b', epoch: 2 };
  await withSerializedProjectStore(store => store.writeEntry(projectEditOwnershipKey(first.id),
    renewedProjectEditOwnership({ projectId: first.id, ...browserOwner, ownerKind: 'browser', baseRevision: 'v1' }, 'v1')));
  const write = { operation: 'set', key, value: { ...other, status: 'awaiting_review' }, browserOwner };
  await executeProjectStoreRequest(write);
  await assert.rejects(setStoredEntry(key, other, { ...browserOwner, epoch: 1 }), /no longer owned/);
  await assert.rejects(setStoredEntry(key, other), /no longer owned/);
  await assert.rejects(executeProjectStoreRequest({ ...write, browserOwner: { ...browserOwner, epoch: 0 } }), /invalid/);
  assert.deepEqual((await getStoredEntry(key)).value, write.value);
}

async function verifyConcurrentVersionUpdates(): Promise<void> {
  const { getStoredEntry } = await import('./project-store.ts');
  const { executeProjectStoreRequest } = await import('../project-store-transport.ts');
  const { docFromTimeline } = await import('../../src/persist/projectStore.ts');
  const { configureSharedKvBackend, resetSharedKvMemory } = await import('../../src/persist/sharedKv.ts');
  const { deleteVersion, listVersions, prepareBrollVersion, saveAutomaticVersion, saveVersion } =
    await import('../../src/persist/versionStore.ts');
  const projectId = 'version-race';
  const key = `versions:${projectId}`;
  const doc = docFromTimeline({ fps: 30, width: 1920, height: 1080, selectedId: null, items: [] });
  const receipt = { task: 'task-b', before: 'rev-before', after: 'rev-after', shots: ['shot-b'] };
  const withWindow = (request: unknown) => executeProjectStoreRequest(request);
  let windowRequest = withWindow;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    openChatCutDesktop: { projectStore: (request: unknown) => windowRequest(request) },
  } });
  try {
    assert.deepEqual(await listVersions(projectId), []);
    const rollback = { id: 'broll-b', name: '窗口 B 的整轮回撤点', createdAt: Date.now(), doc, automatic: true, broll: receipt };
    const future = { id: 'future', name: '新版记录', createdAt: 1, doc: { version: 999 } };
    await executeProjectStoreRequest({ operation: 'set', key, value: [rollback, future] });
    const manual = await saveVersion(projectId, '窗口 A 的手动快照', doc);
    assert.deepEqual((await listVersions(projectId)).map((version) => version.id).sort(), [manual.id, rollback.id].sort(),
      '窗口 A 的历史缓存不得覆盖窗口 B 的回撤点');

    function interleaveInsert(inserted: unknown) {
      let interleaved = false;
      windowRequest = async (request) => {
        const response = await withWindow(request);
        if (!interleaved && (request as { operation?: string; key?: string }).operation === 'entry'
          && (request as { key?: string }).key === key) {
          interleaved = true;
          const stored = (await getStoredEntry(key)).value as unknown[];
          await withWindow({ operation: 'set', key, value: [inserted, ...stored] });
        }
        return response;
      };
      return () => assert.ok(interleaved, '读写之间应发生窗口 B 的写入');
    }
    const other = { ...rollback, id: 'broll-c', broll: { ...receipt, task: 'task-c' } };
    const assertDeleteInterleaved = interleaveInsert(other);
    await deleteVersion(projectId, manual.id);
    assertDeleteInterleaved();
    assert.deepEqual((await listVersions(projectId)).map((version) => version.id).sort(), [other.id, rollback.id].sort());
    assert.ok(((await getStoredEntry(key)).value as unknown[]).some((version) => JSON.stringify(version) === JSON.stringify(future)));

    assert.equal(await saveAutomaticVersion(projectId, '重复自动保存', doc), null);
    const otherManual = { ...rollback, automatic: false, id: 'manual-d', broll: undefined };
    const assertUpdateInterleaved = interleaveInsert(otherManual);
    const updated = await prepareBrollVersion(projectId, doc, { ...receipt, after: 'retry', shots: ['retry'] }, rollback.id);
    assertUpdateInterleaved();
    assert.equal(updated.id, rollback.id);
    assert.equal((await listVersions(projectId)).find((version) => version.id === rollback.id)?.broll?.after, 'retry');
    assert.ok((await listVersions(projectId)).some((version) => version.id === otherManual.id));

    const competingReceipt = { ...receipt, task: 'competing-task' };
    const competing = { ...rollback, id: 'same-broll-task', broll: competingReceipt };
    const assertBrollInterleaved = interleaveInsert(competing);
    assert.equal((await prepareBrollVersion(projectId, doc, competingReceipt)).id, competing.id);
    assertBrollInterleaved();
    assert.equal((await listVersions(projectId)).filter((version) => version.broll?.task === competingReceipt.task).length, 1);

    const changedDoc = { ...doc, timelines: doc.timelines.map((timeline) => ({ ...timeline, name: '并发自动保存' })) };
    const automatic = { ...rollback, id: 'automatic-b', doc: changedDoc, createdAt: Date.now() + 100, broll: undefined };
    const assertAutoInterleaved = interleaveInsert(automatic);
    assert.equal(await saveAutomaticVersion(projectId, '并发自动保存', changedDoc), null);
    assertAutoInterleaved();
    assert.equal((await listVersions(projectId)).filter((version) => version.doc.timelines[0]?.name === '并发自动保存').length, 1);

    // Successful authoritative reads/writes never leave a stale IDB version
    // mirror capable of resurrecting deleted snapshots on a later bootstrap.
    const { localGet, localSet } = await import('../../src/persist/sharedKvLocal.ts');
    const { markPendingKey } = await import('../../src/persist/sharedKvPending.ts');
    assert.equal(await localGet(key), undefined);
    // Simulate an old migrated browser's cache and unrelated unsynced setting.
    await localSet(key, [manual]);
    const pendingSetting = 'version-test:pending-setting';
    await localSet(pendingSetting, true);
    await markPendingKey(pendingSetting);
    configureSharedKvBackend(undefined);
    assert.ok(!(await listVersions(projectId)).some((version) => version.id === manual.id));
    assert.equal(await localGet(key), undefined);
    windowRequest = async () => { throw new Error('disconnected'); };
    await assert.rejects(saveVersion(projectId, '断开后的保存', doc), /disconnected/);
    assert.equal(await localGet(key), undefined);
  } finally {
    Reflect.deleteProperty(globalThis, 'window');
    resetSharedKvMemory();
  }
}

const storeRoot = await mkdtemp(join(tmpdir(), 'openchatcut-project-store-'));
try {
  await verifyAtomicWriteOrdering();
  await verifyCorruptEntryIsolation(storeRoot);
  await verifyConcurrentProjectIndexUpdates();
  await verifyConcurrentVersionUpdates();
} finally {
  // runtimeProfile captures HOME at module load; storage modules load inside the isolated scenario.
  const { resetSearchForTests } = await import('../storage/fulltext-search.ts');
  const { resetSqliteStoreForTests } = await import('../storage/sqlite-store.ts');
  resetSearchForTests();
  resetSqliteStoreForTests();
  await rm(storeRoot, { recursive: true, force: true });
}

console.log('project-store.verify: ok');
