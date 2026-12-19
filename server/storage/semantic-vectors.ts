// Semantic vectors via sqlite-vec (phase C): vec0 virtual table with metadata
// columns for scope/asset/source filtering. Server-side TopK search replaces
// the browser-side full-scope ranking after storage initialization.
//
// The extension is loaded lazily; any load failure degrades to "unavailable"
// (the browser keeps its IndexedDB + local-ranking fallback).
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getLoadablePath as sqliteVecPath } from 'sqlite-vec';
import { unpackedPath } from '../media-binaries.ts';
import { SEMANTIC_INFERENCE_CONTRACT, SEMANTIC_LARGE_CANDIDATE, scopeContract, validSemanticScope, projectOfScope } from '../../shared/vector-inference-contract.ts';
import { registerSqliteStoreConnectionCloser, sqliteStoreReady, storePath } from './sqlite-store.ts';

function tableFor(scopeId: string) {
  return scopeContract(scopeId) === SEMANTIC_LARGE_CANDIDATE ? 'semantic_vectors_large' : 'semantic_vectors';
}

export interface SemanticVectorSample {
  assetId: string;
  sampleTime: number;
  generation?: string;
  samplingKey?: string;
  sourceRevision?: string;
  sceneId?: string;
  sceneStart?: number;
  sceneEnd?: number;
  vector: number[];
}

export interface SemanticVectorHit {
  assetId: string;
  sampleTime: number;
  sourceRevision?: string | null;
  sceneId?: string | null;
  sceneStart?: number | null;
  sceneEnd?: number | null;
  distance: number;
}

export interface PruneSemanticResult {
  staleModelRemoved: boolean;
  staleSourceRemoved: boolean;
}

let connection: DatabaseSync | null = null;
let extensionFailed = false;

/** Whether server-side semantic vectors are usable right now (lazy init). */
export function semanticVectorsAvailable(): boolean {
  return openConnection() !== null;
}

function openConnection(): DatabaseSync | null {
  if (!sqliteStoreReady()) return null;
  if (connection) return connection;
  if (extensionFailed) return null;
  try {
    const path = storePath();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(path, { allowExtension: true });
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    // SQLite dlopens the extension itself; inside the packaged archive that needs the unpacked twin.
    db.loadExtension(unpackedPath(sqliteVecPath()));
    for (const model of [SEMANTIC_INFERENCE_CONTRACT, SEMANTIC_LARGE_CANDIDATE]) {
      const table = model === SEMANTIC_LARGE_CANDIDATE ? 'semantic_vectors_large' : 'semantic_vectors';
      db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING vec0(
      embedding float[${model.embeddingDimension}], scope_id text, asset_id text, sample_time float,
      source_revision text, scene_id text, scene_start float, scene_end float, model_version text
    )`);
    }
    // vec0 cannot ALTER an existing virtual table. Keep old vectors readable.
    db.exec(`CREATE TABLE IF NOT EXISTS semantic_sampling (
      scope_id TEXT, asset_id TEXT, sampling_key TEXT, PRIMARY KEY (scope_id, asset_id)
    )`);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('semantic_sampling') WHERE name='generation'").get()) {
      db.exec('ALTER TABLE semantic_sampling ADD COLUMN generation TEXT');
    }
    connection = db;
    return db;
  } catch {
    // Extension missing / unsupported platform → degrade to browser-side index.
    extensionFailed = true;
    return null;
  }
}

/** Close the connection (verify isolation / profile switches). */
export function resetSemanticVectorsForTests(): void {
  connection?.close();
  connection = null;
  extensionFailed = false;
}

// Closing the store must close this connection too: a verifier that deletes its
// temp library on Windows gets EPERM while the file is still open.
registerSqliteStoreConnectionCloser(resetSemanticVectorsForTests);

function requireConnection(): DatabaseSync {
  const db = openConnection();
  if (!db) throw new Error('semantic vectors unavailable');
  return db;
}

function validVector(scopeId: string, value: unknown): value is number[] {
  return Array.isArray(value)
    && value.length === scopeContract(scopeId).embeddingDimension
    && value.every((component) => typeof component === 'number' && Number.isFinite(component));
}

function validAssetId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(value);
}

function publicationKey(scope: string) {
  return (scopeContract(scope) === SEMANTIC_LARGE_CANDIDATE ? 'semantic-large:' : 'semantic-base:') + projectOfScope(scope);
}

// Hold the same SQLite write lock as upsert. A competing build may have
// replaced a generation since the renderer validated its snapshot.
export function publishSemanticVectors(scopeId: string, generations: Record<string, string>, expectedGeneration: string | null = null) {
  if (!validSemanticScope(scopeId) || !Object.keys(generations).length) throw new Error('Invalid semantic publication');
  const db = requireConnection();
  db.exec('BEGIN IMMEDIATE');
  try {
    const prior = db.prepare('SELECT v FROM kv WHERE k = ?').get(publicationKey(scopeId));
    const generation = prior ? JSON.parse(String(prior.v)).generation ?? null : null;
    if (generation !== expectedGeneration) throw new Error('Semantic publication changed during indexing');
    const rows = db.prepare('SELECT asset_id, generation FROM semantic_sampling WHERE scope_id = ?')
      .all(scopeId) as Array<{ asset_id: string; generation: string }>;
    const current = new Map(rows.map(row => [row.asset_id, row.generation]));
    const counts = db.prepare(`SELECT asset_id, COUNT(*) AS n FROM ${tableFor(scopeId)}
      WHERE scope_id = ? AND model_version = ? GROUP BY asset_id`)
      .all(scopeId, scopeContract(scopeId).id) as Array<{ asset_id: string; n: number }>;
    const actual = new Map(counts.map(row => [row.asset_id, row.n]));
    if (Object.entries(generations).some(([id, gen]) => {
      const expected = gen?.match(/-n(\d+)$/)?.[1];
      return !gen || gen !== current.get(id) || !actual.has(id) || (expected && Number(expected) !== actual.get(id));
    })) {
      throw new Error('Semantic index changed during validation');
    }
    const value = { next: scopeId.endsWith('~next'), generation: crypto.randomUUID() };
    db.prepare('INSERT INTO kv(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v')
      .run(publicationKey(scopeId), JSON.stringify(value));
    db.exec('COMMIT');
    return { ok: true } as const;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Replace one asset's samples in one transaction (delete-then-insert). */
export function upsertSemanticVectors(
  scopeId: string,
  assetId: string,
  samples: SemanticVectorSample[],
  staging = false,
): { inserted: number } {
  if (!validSemanticScope(scopeId) || !validAssetId(assetId)) throw new Error('invalid semantic vector scope/asset id');
  if (!Array.isArray(samples) || samples.length > 512) throw new Error('invalid semantic vector batch');
  for (const sample of samples) {
    if ((sample.generation !== undefined && (typeof sample.generation !== 'string' || sample.generation.length > 80))
      || sample.assetId !== assetId || !validVector(scopeId, sample.vector)
      || (sample.samplingKey !== undefined && (typeof sample.samplingKey !== 'string' || sample.samplingKey.length > 128))) {
      throw new Error('invalid semantic vector sample');
    }
  }
  const db = requireConnection();
  const insert = db.prepare(`INSERT INTO ${tableFor(scopeId)}
    (embedding, scope_id, asset_id, sample_time, source_revision, scene_id, scene_start, scene_end, model_version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  db.exec('BEGIN IMMEDIATE');
  try {
    if (staging) {
      const row = db.prepare('SELECT v FROM kv WHERE k = ?').get(publicationKey(scopeId));
      if (row && JSON.parse(String(row.v)).next === scopeId.endsWith('~next')) {
        throw new Error('Semantic staging slot already published');
      }
    }
    db.prepare(`DELETE FROM ${tableFor(scopeId)} WHERE scope_id = ? AND asset_id = ?`).run(scopeId, assetId);
    for (const sample of samples) {
      // vec0 metadata columns do not accept NULL: use explicit defaults.
      insert.run(
        new Float32Array(sample.vector),
        scopeId,
        sample.assetId,
        sample.sampleTime,
        sample.sourceRevision ?? 'legacy',
        sample.sceneId ?? '',
        sample.sceneStart ?? -1,
        sample.sceneEnd ?? -1,
        scopeContract(scopeId).id,
      );
    }
    db.prepare('INSERT OR REPLACE INTO semantic_sampling (scope_id, asset_id, sampling_key, generation) VALUES (?, ?, ?, ?)')
      .run(scopeId, assetId, samples[0]?.samplingKey ?? null, samples[0]?.generation ?? null);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { inserted: samples.length };
}

/** Server-side TopK search (L2 on normalized vectors ≈ cosine ranking). */
export function searchSemanticVectors(
  scopeId: string,
  queryVector: number[],
  limit: number,
): SemanticVectorHit[] {
  if (!validSemanticScope(scopeId) || !validVector(scopeId, queryVector)) throw new Error('invalid semantic search input');
  const bounded = Math.min(100, Math.max(1, Math.round(Number(limit) || 24)));
  const db = requireConnection();
  const rows = db.prepare(`SELECT asset_id, sample_time, source_revision, scene_id, scene_start, scene_end, distance
    FROM ${tableFor(scopeId)}
    WHERE scope_id = ? AND model_version = ? AND embedding MATCH ?
    ORDER BY distance ASC LIMIT ?`).all(scopeId, scopeContract(scopeId).id, new Float32Array(queryVector), bounded) as Array<{
      asset_id: string;
      sample_time: number;
      source_revision: string | null;
      scene_id: string | null;
      scene_start: number | null;
      scene_end: number | null;
      distance: number;
    }>;
  return rows.map((row) => ({
    assetId: row.asset_id,
    sampleTime: row.sample_time,
    sourceRevision: row.source_revision,
    sceneId: row.scene_id,
    sceneStart: row.scene_start,
    sceneEnd: row.scene_end,
    distance: row.distance,
  }));
}

/** Remove stale rows (model change / asset gone / source revision changed). */
export function pruneSemanticVectors(
  scopeId: string,
  validAssetIds: string[],
  validSourceRevisions?: ReadonlyMap<string, string>,
): PruneSemanticResult {
  if (!validSemanticScope(scopeId)) throw new Error('invalid semantic vector scope id');
  const db = requireConnection();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = pruneRows(db, scopeId, new Set(validAssetIds), validSourceRevisions);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function pruneRows(db: DatabaseSync, scopeId: string, valid: Set<string>,
  validSourceRevisions?: ReadonlyMap<string, string>) {
  const rows = db.prepare(`SELECT rowid, asset_id, source_revision, model_version
    FROM ${tableFor(scopeId)} WHERE scope_id = ?`).all(scopeId) as Array<{
      rowid: number;
      asset_id: string;
      source_revision: string | null;
      model_version: string;
    }>;
  let staleModelRemoved = false;
  let staleSourceRemoved = false;
  const remove = db.prepare(`DELETE FROM ${tableFor(scopeId)} WHERE rowid = ?`);
  for (const row of rows) {
    if (row.model_version !== scopeContract(scopeId).id) {
      staleModelRemoved = true;
      remove.run(row.rowid);
      continue;
    }
    if (!valid.has(row.asset_id)) {
      remove.run(row.rowid);
      continue;
    }
    if (validSourceRevisions && row.source_revision !== validSourceRevisions.get(row.asset_id)) {
      staleSourceRemoved = true;
      remove.run(row.rowid);
    }
  }
  db.prepare(`DELETE FROM semantic_sampling WHERE scope_id = ? AND asset_id NOT IN
    (SELECT asset_id FROM ${tableFor(scopeId)} WHERE scope_id = ?)`).run(scopeId, scopeId);
  return { staleModelRemoved, staleSourceRemoved };
}

/** Remove every vector of a scope. */
export function clearSemanticVectors(scopeId: string): void {
  if (!validSemanticScope(scopeId)) throw new Error('invalid semantic vector scope id');
  const db = openConnection();
  if (!db) {
    // IDB-only hosts have no vector table. A real table must not be silently left behind.
    if (!existsSync(storePath())) return;
    const inspect = new DatabaseSync(storePath(), { readOnly: true });
    try {
      if (!inspect.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(tableFor(scopeId))) return;
      throw new Error('Existing semantic vectors unavailable for cleanup');
    } finally { inspect.close(); }
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM semantic_sampling WHERE scope_id = ?').run(scopeId);
    db.prepare(`DELETE FROM ${tableFor(scopeId)} WHERE scope_id = ?`).run(scopeId);
    const key = publicationKey(scopeId);
    const pointer = db.prepare('SELECT v FROM kv WHERE k = ?').get(key);
    if (pointer && JSON.parse(String(pointer.v)).next === scopeId.endsWith('~next')) {
      db.prepare('DELETE FROM kv WHERE k = ?').run(key);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// Recover a missing browser cache in bounded pages without applying a query TopK.
export function readVectorPage({ scopeId, assetIds, after, known }: {
  scopeId: string; assetIds: string[]; after: number; known?: Record<string, string>;
}) {
  if (!validSemanticScope(scopeId) || !Array.isArray(assetIds) || !assetIds.length || assetIds.length > 128
    || !assetIds.every(validAssetId) || !Number.isSafeInteger(after) || after < 0) {
    throw new Error('Invalid semantic vector page');
  }
  const keys = requireConnection().prepare(`SELECT asset_id, sampling_key, generation FROM semantic_sampling
    WHERE scope_id = ? AND asset_id IN (${assetIds.map(() => '?').join(',')}) ORDER BY asset_id`)
    .all(scopeId, ...assetIds) as Array<{ asset_id: string; sampling_key: string | null; generation: string | null }>;
  const versions = new Map(keys.map(k => [k.asset_id, k]));
  const manifest = keys.map(k => [k.asset_id, k.generation]);
  assetIds = assetIds.filter(id => !versions.get(id)?.generation || known?.[id] !== versions.get(id)?.generation);
  if (!assetIds.length) return { manifest, records: [], next: null };
  const rows = requireConnection().prepare(`SELECT rowid, asset_id, sample_time, source_revision,
    scene_id, scene_start, scene_end, embedding FROM ${tableFor(scopeId)}
    WHERE scope_id = ? AND model_version = ? AND rowid > ?
      AND asset_id IN (${assetIds.map(() => '?').join(',')}) ORDER BY rowid LIMIT 128`)
    .all(scopeId, scopeContract(scopeId).id, after, ...assetIds) as Array<{
      rowid: number; asset_id: string; sample_time: number; source_revision: string;
      scene_id: string; scene_start: number; scene_end: number; embedding: Uint8Array;
    }>;
  return {
    manifest, next: rows.length === 128 ? rows.at(-1)!.rowid : null,
    records: rows.map(row => ({
      scopeId, samplingKey: versions.get(row.asset_id)?.sampling_key ?? undefined,
      generation: versions.get(row.asset_id)?.generation ?? undefined, assetId: row.asset_id, sampleTime: row.sample_time, sourceRevision: row.source_revision,
      sceneId: row.scene_id || undefined, sceneStart: row.scene_start < 0 ? undefined : row.scene_start,
      sceneEnd: row.scene_end < 0 ? undefined : row.scene_end,
      vector: Array.from(new Float32Array(Uint8Array.from(row.embedding).buffer)),
    })),
  };
}
