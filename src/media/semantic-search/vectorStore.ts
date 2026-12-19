import { intactGroups, validEmbedding } from './vectorIntegrity';
import { projectOfScope, scopeContract, SEMANTIC_LARGE_CANDIDATE } from '../../../shared/vector-inference-contract';
import { sourceRevisionOf } from '../../editor/mediaSourceRevision';
import { hasPendingSlot, pendingPolicy } from './semanticSelection';
import type { MediaAsset } from '../../editor/types';
import { SEMANTIC_MODEL_VERSION, type HybridTextHit, type SemanticVectorRecord, type SemanticMatch } from './types';
import {
  projectStoreRemoteAvailable,
  projectStoreWriteCredential,
  requestProjectStore,
} from '../../persist/projectStoreTransport';
import { readSamplingConfig, samplingKey } from './samplingConfig';

const DATABASE_NAME = 'openchatcut-semantic-index';
const STORE_NAME = 'vectors';
const DATABASE_VERSION = 2;
const SCOPE_MODEL_INDEX = 'by-scope-model';
const SCOPE_ASSET_INDEX = 'by-scope-asset';
const SAMPLE_TIME_KEY_PRECISION = 3;
type PromiseResolvers<T> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};
const promiseConstructor = Promise as unknown as {
  withResolvers<T>(): PromiseResolvers<T>;
};
const mutationQueues = new Map<string, Promise<unknown>>();

function serializeScopeMutation<T>(scopeId: string, operation: () => Promise<T>): Promise<T> {
  const previous = mutationQueues.get(scopeId) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(operation);
  mutationQueues.set(scopeId, current);
  return current.finally(() => {
    if (mutationQueues.get(scopeId) === current) mutationQueues.delete(scopeId);
  });
}

interface StoredVector {
  key: string;
  modelVersion: string;
  scopeId?: string;
  assetId: string;
  sampleTime: number;
  pendingSync?: boolean;
  generation?: string;
  samplingKey?: string;
  sourceRevision?: string;
  sceneId?: string;
  sceneStart?: number;
  sceneEnd?: number;
  vector: Float32Array;
}

function versionFor(scopeId: string) {
  return scopeContract(scopeId) === SEMANTIC_LARGE_CANDIDATE ? SEMANTIC_LARGE_CANDIDATE.id : SEMANTIC_MODEL_VERSION;
}

const recordKey = (record: SemanticVectorRecord) =>
  `${versionFor(record.scopeId)}:${record.scopeId}:${record.assetId}:${record.sourceRevision ?? 'legacy'}:${record.sampleTime.toFixed(SAMPLE_TIME_KEY_PRECISION)}`;

function openDatabase(signal?: AbortSignal): Promise<IDBDatabase> {
  signal?.throwIfAborted();
  const { promise, resolve, reject } = promiseConstructor.withResolvers<IDBDatabase>();
  const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
  request.onupgradeneeded = () => {
    const database = request.result;
    const store = database.objectStoreNames.contains(STORE_NAME)
      ? request.transaction!.objectStore(STORE_NAME)
      : database.createObjectStore(STORE_NAME, { keyPath: 'key' });
    if (!store.indexNames.contains(SCOPE_MODEL_INDEX)) {
      store.createIndex(SCOPE_MODEL_INDEX, ['scopeId', 'modelVersion']);
    }
    if (!store.indexNames.contains(SCOPE_ASSET_INDEX)) {
      store.createIndex(SCOPE_ASSET_INDEX, ['scopeId', 'assetId']);
    }
  };
  const abort = () => reject(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  request.onsuccess = () => {
    signal?.removeEventListener('abort', abort);
    if (signal?.aborted) request.result.close();
    else resolve(request.result);
  };
  request.onerror = () => {
    signal?.removeEventListener('abort', abort);
    reject(request.error ?? new Error('Unable to open semantic index'));
  };
  return promise;
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore, resolve: (value: T) => void, reject: (reason?: unknown) => void) => void,
): Promise<T> {
  const database = await openDatabase();
  const { promise, resolve, reject } = promiseConstructor.withResolvers<T>();
  const transaction = database.transaction(STORE_NAME, mode);
  const finish = (value: T) => { database.close(); resolve(value); };
  const fail = (reason?: unknown) => { database.close(); reject(reason); };
  transaction.onerror = () => fail(transaction.error);
  run(transaction.objectStore(STORE_NAME), finish, fail);
  return promise;
}

function remoteSemanticAvailable(): boolean {
  return projectStoreRemoteAvailable() && projectStoreWriteCredential();
}

function toWireVector(vector: ArrayLike<number>): number[] {
  return Array.from(vector);
}

/** Hybrid search: text (FTS5) + visual (sqlite-vec) fused server-side (RRF). */
export async function hybridSearchRemote(
  scopeId: string,
  query: string,
  queryVector?: ArrayLike<number>,
): Promise<{ visual: SemanticMatch[]; text: HybridTextHit[] } | null> {
  if (!projectStoreRemoteAvailable()) return null;
  try {
    const response = await fetch('/api/project-store/hybrid-search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({
        query,
        queryVector: queryVector ? toWireVector(queryVector) : undefined,
        projectId: projectOfScope(scopeId), visualScope: scopeId,
        limit: readSamplingConfig().resultLimit,
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error(`hybrid search failed: ${response.status}`);
    const body = await response.json() as {
      hits: Array<{
        kind: string;
        projectId: string;
        ref?: string;
        assetId?: string;
        sampleTime?: number;
        score: number;
      }>;
    };
    const visual: SemanticMatch[] = [];
    const text: HybridTextHit[] = [];
    for (const hit of body.hits) {
      if (hit.kind === 'visual' && hit.assetId) {
        visual.push({
          assetId: hit.assetId,
          sampleTime: hit.sampleTime ?? 0,
          score: hit.score,
        });
      } else if (hit.ref && (hit.kind === 'chat' || hit.kind === 'caption' || hit.kind === 'transcript')) {
        text.push({
          kind: hit.kind,
          projectId: hit.projectId,
          ref: hit.ref,
          score: hit.score,
        });
      }
    }
    return { visual, text };
  } catch {
    return null;
  }
}

/** Server-side TopK search (sqlite-vec); falls back to local ranking on failure. */
export async function searchSemanticVectorsRemote(
  scopeId: string,
  queryVector: ArrayLike<number>,
  limit?: number,
): Promise<SemanticMatch[] | null> {
  if (!projectStoreRemoteAvailable()) return null;
  const config = readSamplingConfig();
  try {
    const response = await requestProjectStore({
      operation: 'semantic-vectors-search',
      scopeId,
      queryVector: toWireVector(queryVector),
      limit: limit ?? config.resultLimit,
    });
    const hits = (response as { semanticVectors?: Array<{
      assetId: string;
      sampleTime: number;
      sourceRevision?: string | null;
      sceneId?: string | null;
      sceneStart?: number | null;
      sceneEnd?: number | null;
      distance: number;
    }> }).semanticVectors;
    if (!hits) return null;
    // Normalized vectors: cosine = 1 - d²/2. Scene-less rows carry '' defaults.
    return hits.map((hit) => ({
      assetId: hit.assetId,
      sampleTime: hit.sampleTime,
      sourceRevision: hit.sourceRevision ?? undefined,
      sceneId: hit.sceneId || undefined,
      sceneStart: hit.sceneStart != null && hit.sceneStart >= 0 ? hit.sceneStart : undefined,
      sceneEnd: hit.sceneEnd != null && hit.sceneEnd >= 0 ? hit.sceneEnd : undefined,
      score: Math.max(0, 1 - hit.distance * hit.distance / 2),
    }));
  } catch {
    // Retry on the next operation.
    return null;
  }
}

export async function readSemanticVectors(scopeId: string, ids?: ReadonlySet<string>, signal?: AbortSignal): Promise<SemanticVectorRecord[]> {
  const db = await openDatabase(signal);
  try {
    signal?.throwIfAborted();
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const abort = () => {
      try { tx.abort(); } catch { /* already complete */ }
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const read = (index: string, key: string[]) => new Promise<StoredVector[]>((resolve, reject) => {
        const req = store.index(index).getAll(IDBKeyRange.only(key));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(signal?.reason ?? req.error);
      });
      const rows = ids && ids.size <= 128
        ? (await Promise.all([...ids].map(id => read(SCOPE_ASSET_INDEX, [scopeId, id])))).flat()
        : await read(SCOPE_MODEL_INDEX, [scopeId, versionFor(scopeId)]);
      signal?.throwIfAborted();
      return rows.filter(r => r.modelVersion === versionFor(scopeId) && (!ids || ids.has(r.assetId)))
        .map(({ key: _key, modelVersion: _version, ...record }) => ({ ...record, scopeId }));
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  } finally {
    db.close();
  }
}

export function replaceAssetVectors(
  scopeId: string,
  assetId: string,
  records: SemanticVectorRecord[],
  staging = false,
): Promise<void> {
  return serializeScopeMutation(scopeId, async () => {
    if (records.some(r => r.scopeId !== scopeId || r.assetId !== assetId || !validEmbedding(scopeId, r.vector))) {
      throw new Error('Invalid semantic vector or scope');
    }
    const generation = Date.now() + '-' + crypto.randomUUID() + '-n' + records.length;
    let saved = false;
    if (remoteSemanticAvailable()) {
      try {
        await requestProjectStore({
          operation: 'semantic-vectors-upsert',
          ...(staging || hasPendingSlot(scopeId) ? { staging: true } : {}),
          scopeId,
          assetId,
          samples: records.map((record) => ({
            assetId: record.assetId,
            generation, samplingKey: record.samplingKey,
            sampleTime: record.sampleTime,
            sourceRevision: record.sourceRevision,
            sceneId: record.sceneId,
            sceneStart: record.sceneStart,
            sceneEnd: record.sceneEnd,
            vector: toWireVector(record.vector),
          })),
        });
        saved = true;
      } catch (error) {
        if (String(error).includes('Semantic staging slot already published')) throw error;
        // A transport failure can retain a local copy for retry.
      }
    }
    // Either store can independently back a query.
    await withStore<void>('readwrite', (store, resolve, reject) => {
      const request = store.index(SCOPE_ASSET_INDEX).getAllKeys(IDBKeyRange.only([scopeId, assetId]));
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        for (const key of request.result) store.delete(key);
        for (const record of records) store.put({ ...toStoredVector(record), generation, pendingSync: !saved });
        store.transaction.oncomplete = () => resolve();
      };
    }).catch(async error => {
      if (!saved) throw error;
      // A rolled-back transaction can leave stale frames for the same source.
      // Never acknowledge success if that cache can still mask the replacement.
      if (typeof indexedDB === 'undefined') return;
      const previous = await readSemanticVectors(scopeId, new Set([assetId]));
      if (previous.some(r => r.assetId === assetId)) throw error;
    });
  });
}

export interface PruneSemanticResult {
  staleModelRemoved: boolean;
  staleSourceRemoved: boolean;
}

export async function pruneSemanticVectors(
  scopeId: string,
  validAssetIds: Set<string>,
  validSourceRevisions?: ReadonlyMap<string, string>,
): Promise<PruneSemanticResult> {
  return serializeScopeMutation(scopeId, async () => {
    if (remoteSemanticAvailable() && !hasPendingSlot(scopeId)) {
      try {
        await requestProjectStore({
          operation: 'semantic-vectors-prune',
          scopeId,
          validAssetIds: [...validAssetIds],
          validSourceRevisions: validSourceRevisions ? Object.fromEntries(validSourceRevisions) : undefined,
        });
      } catch {
        // Retry on the next operation.
      }
    }
    const existing = await readStoredVectors();
    const staleModelRemoved = existing.some((item) => item.scopeId === scopeId
      && item.modelVersion !== versionFor(scopeId));
    const staleSourceRemoved = validSourceRevisions !== undefined && existing.some((item) => (
      item.scopeId === scopeId
      && item.modelVersion === versionFor(scopeId)
      && validAssetIds.has(item.assetId)
      && item.sourceRevision !== validSourceRevisions.get(item.assetId)
    ));
    await withStore<void>('readwrite', (store, resolve) => {
      for (const item of existing) {
        if (shouldPruneVector(item, scopeId, validAssetIds, validSourceRevisions)) store.delete(item.key);
      }
      store.transaction.oncomplete = () => resolve();
    }).catch(() => undefined);
    return { staleModelRemoved, staleSourceRemoved };
  });
}

export function shouldPruneVector(
  item: Pick<StoredVector, 'scopeId' | 'modelVersion' | 'assetId' | 'sourceRevision'>,
  scopeId: string,
  validAssetIds: Set<string>,
  validSourceRevisions?: ReadonlyMap<string, string>,
): boolean {
  if (item.scopeId == null) return true;
  if (item.scopeId !== scopeId) return false;
  return item.modelVersion !== versionFor(scopeId)
    || !validAssetIds.has(item.assetId)
    || (validSourceRevisions !== undefined
      && item.sourceRevision !== validSourceRevisions.get(item.assetId));
}

export async function clearSemanticVectors(scopeId: string): Promise<void> {
  return serializeScopeMutation(scopeId, async () => {
    if (projectStoreRemoteAvailable()) {
      await requestProjectStore({ operation: 'semantic-vectors-clear', scopeId });
      if (typeof indexedDB === 'undefined') return;
    }
    await withStore<void>('readwrite', (store, resolve, reject) => {
      const request = store.index(SCOPE_MODEL_INDEX).getAllKeys([scopeId, versionFor(scopeId)]);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        for (const key of request.result) store.delete(key);
      };
      store.transaction.oncomplete = () => resolve();
    });
  });
}

async function readStoredVectors(): Promise<StoredVector[]> {
  if (typeof indexedDB === 'undefined') return [];
  return withStore<StoredVector[]>('readonly', (store, resolve, reject) => {
    const request = store.getAll();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result as StoredVector[]);
  }).catch(() => [] as StoredVector[]);
}

function toStoredVector(record: SemanticVectorRecord): StoredVector {
  return {
    key: recordKey(record),
    modelVersion: versionFor(record.scopeId),
    scopeId: record.scopeId,
    assetId: record.assetId,
    sourceRevision: record.sourceRevision,
    sceneId: record.sceneId,
    sceneStart: record.sceneStart,
    samplingKey: record.samplingKey,
    sceneEnd: record.sceneEnd,
    sampleTime: record.sampleTime,
    vector: new Float32Array(record.vector),
  };
}

// Use the same current snapshot for panel and Agent, including SQLite-only legacy assets.
export async function readFreshVectors(scopeId: string, assets: MediaAsset[], onPartial?: () => void, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const revisions = new Map(assets.map(a => [a.id, sourceRevisionOf(a)]));
  let localError: unknown;
  if (!revisions.size) return [];
  const timeout = AbortSignal.timeout(15000);
  const local = await readSemanticVectors(scopeId, new Set(revisions.keys()),
    signal ? AbortSignal.any([signal, timeout]) : timeout).catch(error => {
    localError = error;
    return [] as SemanticVectorRecord[];
  });
  return recoverVectorCache(scopeId, revisions, local, localError, onPartial, signal);
}

export async function recoverVectorCache(scopeId: string, revisions: ReadonlyMap<string, string>,
  local: SemanticVectorRecord[], localError?: unknown, onPartial?: () => void, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const fresh = (r: SemanticVectorRecord) => revisions.has(r.assetId) && revisions.get(r.assetId) === r.sourceRevision;
  const pinned = hasPendingSlot(scopeId);
  const expected = pendingPolicy(scopeId);
  const result = intactGroups(scopeId, local.filter(fresh), onPartial)
    .filter(row => !expected || !row.samplingKey || row.samplingKey.split(':uniform:')[0] === expected);
  const policy = expected ?? samplingKey();
  if (!revisions.size) return [];
  if (!projectStoreRemoteAvailable()) {
    if (localError) throw localError;
    return result;
  }
  const ids = [...revisions.keys()];
  const byId = new Map(result.map(r => [r.assetId, r]));
  const deadline = AbortSignal.timeout(15000);
  const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const recovered = new Map<string, SemanticVectorRecord[]>();
  try {
    for (let i = 0; i < ids.length; i += 128) {
      const assetIds = ids.slice(i, i + 128);
      const known = Object.fromEntries(assetIds.flatMap(id => {
        const generation = byId.get(id)?.generation;
        return generation ? [[id, generation]] : [];
      }));
      let manifest: string | undefined;
      let confirmed: Set<string> | undefined;
      let after = 0;
      const batch: SemanticVectorRecord[] = [];
      for (;;) {
        bounded.throwIfAborted();
        const response = await requestProjectStore({ operation: 'semantic-vectors-read', scopeId, assetIds, after, known }, bounded);
        bounded.throwIfAborted();
        const page = (response as { semanticVectors: { manifest?: unknown; next: number | null; records: SemanticVectorRecord[] } }).semanticVectors;
        const version = JSON.stringify(page.manifest);
        if (after && version !== manifest) throw new Error('Index changed while reading pages');
        manifest = version;
        if (Array.isArray(page.manifest)) confirmed = new Set(page.manifest.map(entry => entry[0]));
        batch.push(...page.records.filter(fresh));
        if (page.next === null) break;
        if (!(page.next > after)) throw new Error('Invalid vector cursor');
        after = page.next;
      }
      // A complete manifest plus the legacy rows is authoritative for synced
      // assets only. Never infer deletion from a failed or partial read.
      if (confirmed) {
        for (const row of batch) confirmed.add(row.assetId);
        for (const id of assetIds) {
          const cached = byId.get(id);
          if (cached && !cached.pendingSync && !confirmed.has(id)) recovered.set(id, []);
        }
      }
      for (const record of intactGroups(scopeId, batch, onPartial)) {
        const prior = byId.get(record.assetId);
        if (pinned && prior) {
          if (prior.generation !== record.generation) prior.pendingSync = true;
          continue;
        }
        if (pinned && expected && record.samplingKey && record.samplingKey.split(':uniform:')[0] !== expected) continue;
        if (prior?.generation && (!record.generation || prior.generation >= record.generation)) continue;
        if (prior && !record.generation && record.samplingKey !== policy) continue;
        const group = recovered.get(record.assetId) ?? [];
        group.push(record);
        recovered.set(record.assetId, group);
      }
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (localError) throw error;
    onPartial?.();
  }
  if (pinned) for (const row of result) if (byId.get(row.assetId)?.pendingSync) row.pendingSync = true;
  if (result.some(r => r.pendingSync && !recovered.has(r.assetId))) onPartial?.();
  return result.filter(r => !recovered.has(r.assetId)).concat([...recovered.values()].flat());
}
