import { samplingKey } from './samplingConfig';
import { isProjectStoreRequest } from '../../../shared/project-store-validation';
// Phase C verify: semantic vector store routes writes/search/prune/clear to
// the project store (server → sqlite-vec) when reachable, keeps IndexedDB as
// the offline fallback. Node run: window mock for the transport; the IDB
// paths stay untouched (no indexedDB in Node).
import assert from 'node:assert/strict';
import { SEMANTIC_MODEL_VERSION } from './types';
import {
  clearSemanticVectors, readFreshVectors, recoverVectorCache,
  pruneSemanticVectors,
  replaceAssetVectors,
  searchSemanticVectorsRemote,
} from './vectorStore';

const requests: Array<{ request: unknown }> = [];

function installTransport(): void {
  requests.length = 0;
  (globalThis as Record<string, unknown>).window = {
    openChatCutDesktop: {
      projectStore: async (request: unknown) => {
        requests.push({ request });
        return { ok: true };
      },
    },
  };
}

function uninstallTransport(): void {
  delete (globalThis as Record<string, unknown>).window;
}

function record(assetId: string, sampleTime: number): { scopeId: string; assetId: string; sampleTime: number; sourceRevision?: string; vector: Float32Array } {
  const vector = new Float32Array(512);
  vector[0] = 1;
  return { scopeId: 'project-a', assetId, sampleTime, sourceRevision: 'rev-1', vector };
}

async function main(): Promise<void> {
  installTransport();

  // ── replaceAssetVectors → server upsert request ──
  await replaceAssetVectors('project-a', 'asset-1', [record('asset-1', 0)]);
  await assert.rejects(replaceAssetVectors('project-a', 'asset-1', [
    { ...record('asset-1', 0), vector: new Float32Array(768) },
  ]), /Invalid semantic vector/);
  assert.equal(requests.length, 1, 'replace must issue one server upsert');
  const upsert = requests[0]!.request as {
    operation: string;
    scopeId: string;
    assetId: string;
    samples: Array<{ vector: number[] }>;
  };
  assert.ok(isProjectStoreRequest(upsert));
  assert.ok(isProjectStoreRequest({ operation: 'semantic-vectors-read', scopeId: 'project-a', assetIds: ['a'], after: 0 }));
  assert.equal(upsert.operation, 'semantic-vectors-upsert');
  assert.equal(upsert.scopeId, 'project-a');
  assert.equal(upsert.assetId, 'asset-1');
  assert.equal(upsert.samples[0]!.vector.length, 512, 'Float32Array must be wire-converted to number[]');

  // ── remote search → server search request with the scope id ──
  // (searchSemanticVectorsRemote returns null when the server answers ok:true
  //  without semanticVectors — the browser then falls back to local ranking.)
  const remote = await searchSemanticVectorsRemote('project-a', new Float32Array(512));
  assert.equal(remote, null, 'a server response without hits must fall back to local');
  const searchReq = requests[1]!.request as { operation: string; scopeId: string; limit: number };
  assert.equal(searchReq.operation, 'semantic-vectors-search');
  assert.equal(searchReq.scopeId, 'project-a');
  assert.ok(searchReq.limit > 0);

  // ── server hit mapping: distance → cosine score, '' scene defaults → undefined ──
  (globalThis as Record<string, unknown>).window = {
    openChatCutDesktop: {
      projectStore: async (request: unknown) => {
        requests.push({ request });
        const search = request as { operation: string };
        if (search.operation === 'semantic-vectors-search') {
          return {
            semanticVectors: [
              { assetId: 'asset-1', sampleTime: 1.5, sourceRevision: 'rev-1', sceneId: '', sceneStart: -1, sceneEnd: -1, distance: 0.2 },
            ],
          };
        }
        return { ok: true };
      },
    },
  };
  const hits = await searchSemanticVectorsRemote('project-a', new Float32Array(512));
  assert.ok(hits && hits.length === 1, 'server hits must map to SemanticMatch[]');
  assert.equal(hits[0]!.assetId, 'asset-1');
  assert.equal(hits[0]!.sampleTime, 1.5);
  assert.equal(hits[0]!.sceneId, undefined, 'empty scene defaults must normalize to undefined');
  assert.ok(hits[0]!.score > 0.9, 'distance 0.2 → cosine score ≈ 0.98');
  assert.equal(hits[0]!.sourceRevision, 'rev-1');

  const desktop = window.openChatCutDesktop!;
  const original = desktop.projectStore;
  Object.assign(desktop, { projectStore: async () => ({ semanticVectors: {
    records: [record('asset-1', 0), record('asset-2', 1)], next: null,
  } }) });
  const recovered = await readFreshVectors('project-a', [{
    id: 'asset-1', src: '/demo', name: 'demo', durationInFrames: 30, kind: 'video', sourceRevision: 'rev-1',
  }]);
  assert.equal(recovered.length, 1);
  const old = { ...record('asset-1', 1), samplingKey: 'fast' };
  const { syncCachedAssets } = await import('./semanticOperations');
  const cachedAsset = { id: 'asset-1', src: '/demo', name: 'demo', durationInFrames: 30,
    kind: 'video' as const, sourceRevision: 'rev-1' };
  const unsynced = [{ ...old, pendingSync: true }];
  Object.assign(desktop, { projectStore: original });
  const legacy = record('asset-1', 0);
  assert.deepEqual(await syncCachedAssets('project-a', [cachedAsset], [legacy], new AbortController().signal), []);
  const migratedWrite = requests.at(-1)?.request as { samples: Array<{ generation: string; samplingKey?: string }> };
  assert.match(migratedWrite.samples[0]!.generation, /-n1$/);
  assert.equal(migratedWrite.samples[0]!.samplingKey, undefined, 'do not invent a sampling policy for legacy vectors');
  const remaining = await syncCachedAssets('project-a', [cachedAsset], unsynced, new AbortController().signal);
  assert.equal(remaining.length, 0);
  const retry = requests.at(-1)?.request as { samples: Array<{ samplingKey: string }> };
  assert.equal(retry.samples[0]?.samplingKey, 'fast', 'keep the original sampling policy on sync retry');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (k: string) => k === 'cc.semanticLocal.project-a' ? 'project-a' : k === 'cc.semanticPolicy.project-a' ? 'fast' : null,
  } });
  try {
    let pruned = false;
    Object.assign(desktop, { projectStore: async (request: { staging?: boolean }) => {
      if (request.staging) throw new Error('Semantic staging slot already published');
      pruned = true;
      return { ok: true };
    } });
    await assert.rejects(syncCachedAssets('project-a', [cachedAsset], unsynced,
      new AbortController().signal), /already published/);
    await pruneSemanticVectors('project-a', new Set());
    assert.equal(pruned, false, 'local-only slots cannot prune another origin’s published samples');
    Object.assign(desktop, { projectStore: async () => ({ semanticVectors: {
      records: [{ ...old, generation: '300-other', samplingKey: 'dense1:3:96:96:60' }], next: null,
    } }) });
    const pinned = await recoverVectorCache('project-a', new Map([['asset-1', 'rev-1']]),
      [{ ...old, generation: '200-local' }]);
    assert.equal(pinned[0]?.generation, '200-local');
    assert.equal(pinned[0]?.pendingSync, true);
    Object.assign(desktop, { projectStore: async () => ({ semanticVectors: {
      records: [old], manifest: [], next: null,
    } }) });
    const migrated = await recoverVectorCache('project-a', new Map([['asset-1', 'rev-1'], ['asset-2', 'rev-1']]),
      [{ ...record('asset-2', 0), pendingSync: true }]);
    assert.deepEqual(migrated.map(r => r.assetId).sort(), ['asset-1', 'asset-2']);
    Object.assign(desktop, { projectStore: async () => { throw new Error('offline'); } });
    assert.deepEqual(await recoverVectorCache('project-a', new Map([['asset-1', 'rev-1']]), [legacy]), [legacy]);
  } finally { Reflect.deleteProperty(globalThis, 'localStorage'); }
  assert.equal((await syncCachedAssets('project-a', [{ ...cachedAsset, sourceRevision: 'new' }],
    unsynced, new AbortController().signal)).length, 1, 'changed sources must be re-encoded');
  const latest = { ...record('asset-1', 9), samplingKey: samplingKey() };
  const revisions = new Map([['asset-1', 'rev-1']]);
  Object.assign(desktop, { projectStore: async () => ({ semanticVectors: { records: [latest], next: null } }) });
  assert.deepEqual(await recoverVectorCache('project-a', revisions, [old]), [latest]);
  const updated = { ...latest, generation: '200-new' };
  const previous = { ...latest, generation: '100-old', sampleTime: 1 };
  Object.assign(desktop, { projectStore: async () => ({ semanticVectors: { records: [], manifest: [], next: null } }) });
  assert.deepEqual(await recoverVectorCache('project-a', revisions, [previous]), []);
  const unsyncedCopy = { ...previous, pendingSync: true };
  assert.deepEqual(await recoverVectorCache('project-a', revisions, [unsyncedCopy]), [unsyncedCopy]);
  Object.assign(desktop, { projectStore: async () => ({ semanticVectors: { records: [updated], next: null } }) });
  assert.deepEqual(await recoverVectorCache('project-a', revisions, [previous]), [updated]);
  const pair = [1, 2].map(sampleTime => ({ ...updated, sampleTime, generation: '200-current-n2' }));
  let seenKnown: unknown;
  Object.assign(desktop, { projectStore: async (req: { known?: unknown }) => {
    seenKnown = req.known;
    return { semanticVectors: { records: pair, next: null } };
  } });
  const damaged = [pair[0]!, { ...pair[1]!, vector: new Float32Array(768) }];
  assert.deepEqual(await recoverVectorCache('project-a', revisions, damaged), pair);
  assert.deepEqual(seenKnown, {});
  assert.deepEqual(await recoverVectorCache('project-a', revisions, pair.slice(0, 1)), pair);
  assert.deepEqual(seenKnown, {});
  const controller = new AbortController();
  let pages = 0;
  Object.assign(desktop, { projectStore: async () => {
    pages++;
    if (pages === 1) return { semanticVectors: { records: [updated], next: 1 } };
    controller.abort();
    return new Promise(() => {});
  } });
  await assert.rejects(recoverVectorCache('project-a', revisions, [previous], undefined, undefined, controller.signal),
    { name: 'AbortError' });
  assert.equal(pages, 2);
  Object.assign(desktop, { projectStore: async () => { throw new Error('offline'); } });
  let partial = false;
  assert.deepEqual(await recoverVectorCache('project-a', revisions, [old], undefined, () => { partial = true; }), [old]);
  assert.ok(partial);
  Object.assign(desktop, { projectStore: original });

  // ── prune + clear → server requests ──
  await pruneSemanticVectors('project-a', new Set(['asset-1']));
  const pruneReq = requests[requests.length - 1]!.request as { operation: string; validAssetIds: string[] };
  assert.equal(pruneReq.operation, 'semantic-vectors-prune');
  assert.deepEqual(pruneReq.validAssetIds, ['asset-1']);
  await clearSemanticVectors('project-a');
  const clearReq = requests[requests.length - 1]!.request as { operation: string; scopeId: string };
  assert.equal(clearReq.operation, 'semantic-vectors-clear');
  assert.equal(clearReq.scopeId, 'project-a');

  // ── offline: no transport → search falls back to local ranking ──
  // (the IDB write paths are browser-only and unchanged; Node has no IDB.)
  uninstallTransport();
  const offline = await searchSemanticVectorsRemote('project-a', new Float32Array(512));
  assert.equal(offline, null, 'offline must fall back to local ranking');

  console.log(`✓ semantic vectorStore verify: upsert/search/prune/clear routing + hit mapping + offline fallback passed (${SEMANTIC_MODEL_VERSION})`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
