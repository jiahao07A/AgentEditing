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

const storeRoot = await mkdtemp(join(tmpdir(), 'openchatcut-project-store-'));
try {
  await verifyAtomicWriteOrdering();
  await verifyCorruptEntryIsolation(storeRoot);
  await verifyConcurrentProjectIndexUpdates();
} finally {
  // runtimeProfile captures HOME at module load; storage modules load inside the isolated scenario.
  const { resetSearchForTests } = await import('../storage/fulltext-search.ts');
  const { resetSqliteStoreForTests } = await import('../storage/sqlite-store.ts');
  resetSearchForTests();
  resetSqliteStoreForTests();
  await rm(storeRoot, { recursive: true, force: true });
}

console.log('project-store.verify: ok');
