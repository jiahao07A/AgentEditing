// SQLite-backed project-store lifecycle and primitives.
//
// Initialization imports legacy data atomically before any database access.
// SQLite is the sole persistent backend; original JSON files remain backups.
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PROJECT_MEDIA_PREFIXES, projectIdFromProjectStoreKey, projectMediaRecords } from '../../shared/project-store-validation.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { DRAFT_RUNTIME_PREFIXES, draftMediaRecords } from '../../shared/agent-draft-media.ts';
import { ensureMediaStamps, mediaStampLookup } from './relocated-media.ts';
import {
  RECEIPT_PHASE,
  ensureJsonImported,
  readAuthoritativeImportReceipt,
} from './sqlite-migration.ts';

export interface StoredEntryValue {
  found: boolean;
  value?: unknown;
}

let database: DatabaseSync | null = null;
let databaseHadKvTableAtOpen = false;
let initialization: Promise<void> | undefined;
let ready = false;

export function storePath(): string {
  const profile = runtimeProfile();
  // Keep the database outside the read-only legacy backup directory.
  return join(profile.rootDir, 'project-store-v1.sqlite3');
}

function openDatabase(): DatabaseSync {
  if (database) return database;
  const path = storePath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const existingKvTable = db.prepare(`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kv'
    `).get() as { name?: string } | undefined;
    databaseHadKvTableAtOpen = existingKvTable?.name === 'kv';
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS kv (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS shared_bins (
        id INTEGER PRIMARY KEY CHECK(id=1),
        revision INTEGER NOT NULL,
        catalog TEXT NOT NULL
      );
    `);
    ensureMediaStamps(db);
    database = db;
    return db;
  } catch (error) {
    try { db.close(); } catch { /* preserve the initialization error */ }
    throw error;
  }
}

/** Readiness only: never opens a database or selects a different backend. */
export function sqliteStoreReady(): boolean {
  return ready;
}

/** All callers share one startup import; failure blocks every storage operation. */
export function initializeSqliteProjectStore(): Promise<void> {
  initialization ??= Promise.resolve().then(() => {
    const db = openDatabase();
    ensureJsonImported(db, runtimeProfile(), databaseHadKvTableAtOpen);
    const receipt = readAuthoritativeImportReceipt(db);
    if (!receipt || receipt.phase !== RECEIPT_PHASE) {
      throw new Error('SQLite initialization completed without an authoritative receipt');
    }
    ready = true;
  }).catch((error: unknown) => {
    ready = false;
    initialization = undefined;
    throw error;
  });
  return initialization;
}

function requireDatabase(): DatabaseSync {
  if (!ready || !database) throw new Error('SQLite project store is not initialized');
  return database;
}

/**
 * Connections the store owns besides its main one. fulltext-search.ts and
 * semantic-vectors.ts each hold a second long-lived DatabaseSync on the same
 * file, and Windows refuses to delete a file while a handle is open: a verifier
 * that closed only the main connection still failed its temp-library cleanup
 * with EPERM after the assertions had passed. Those modules register their own
 * closer at import time (importing them from here would be a cycle).
 */
const connectionClosers = new Set<() => void>();

export function registerSqliteStoreConnectionCloser(closer: () => void): void {
  connectionClosers.add(closer);
}

/** Desktop shutdown: release search/vector handles before the main WAL connection. */
export function closeSqliteProjectStore(): void {
  ready = false;
  const errors: unknown[] = [];
  for (const close of connectionClosers) {
    try { close(); } catch (error) { errors.push(error); }
  }
  try {
    database?.close();
    database = null;
    databaseHadKvTableAtOpen = false;
  } catch (error) { errors.push(error); } // retain the handle so shutdown can retry
  initialization = undefined;
  ready = false;
  if (errors.length) throw new AggregateError(errors, 'Unable to close all SQLite project-store connections');
}

export const resetSqliteStoreForTests = closeSqliteProjectStore;

export function uploadStampLookup() {
  return mediaStampLookup(requireDatabase());
}

// Keep the library catalog out of project snapshots and portable project transfers.
export function readSharedCatalog(): unknown {
  const row = requireDatabase().prepare('SELECT catalog FROM shared_bins WHERE id=1').get();
  return row ? JSON.parse(String(row.catalog)) : undefined;
}

export function replaceSharedCatalog(expected: number, value: unknown): void {
  const db = requireDatabase();
  const changed = expected === 0
    ? db.prepare('INSERT OR IGNORE INTO shared_bins VALUES(1,1,?)').run(JSON.stringify(value))
    : db.prepare('UPDATE shared_bins SET revision=revision+1,catalog=? WHERE id=1 AND revision=?')
        .run(JSON.stringify(value), expected);
  if (!changed.changes) throw Error('共享目录已更新，请刷新后重试');
}

const encode = (value: unknown): string => JSON.stringify(value);
const decode = (raw: string): unknown => JSON.parse(raw);

export interface SQLiteImmediateStore {
  readEntry(key: string): StoredEntryValue;
  writeEntry(key: string, value: unknown): void;
  deleteEntry(key: string): void;
}

function immediateStore(db: DatabaseSync): SQLiteImmediateStore {
  const read = db.prepare('SELECT v FROM kv WHERE k = ?');
  const write = db.prepare(
    'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
  );
  const remove = db.prepare('DELETE FROM kv WHERE k = ?');
  return {
    readEntry: (key) => {
      const row = read.get(key) as { v: string } | undefined;
      return row ? { found: true, value: decode(row.v) } : { found: false };
    },
    writeEntry: (key, value) => { write.run(key, encode(value)); },
    deleteEntry: (key) => { remove.run(key); },
  };
}

/** Execute a synchronous read/validate/write state transition under SQLite's writer lock. */
export function sqliteImmediateTransaction<T>(work: (store: SQLiteImmediateStore) => T): T {
  const db = requireDatabase();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work(immediateStore(db));
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Full snapshot (equivalent of readDirectoryEntries). */
export async function sqliteReadAll(): Promise<Record<string, unknown>> {
  const rows = requireDatabase().prepare('SELECT k, v FROM kv').all() as Array<{
    k: string;
    v: string;
  }>;
  const entries: Record<string, unknown> = {};
  for (const row of rows) entries[row.k] = decode(row.v);
  return entries;
}

/** A cleanup batch can check many files. Stream only media-bearing project
 * rows and keep the derived index, never a second copy of all chat/runtime data.
 * total_changes covers this connection, data_version covers other connections. */
export function cachedProjectScan<T>(scan: (documents: Iterable<unknown>) => T): () => T {
  const cache = new WeakMap<DatabaseSync, { version: string; result: T }>();
  const patterns = [...PROJECT_MEDIA_PREFIXES, ...DRAFT_RUNTIME_PREFIXES].map(prefix => prefix + '*');
  const query = 'SELECT k, v FROM kv WHERE ' + patterns.map(() => 'k GLOB ?').join(' OR ');
  return () => {
    const db = requireDatabase();
    const version = JSON.stringify(db.prepare(
      'SELECT total_changes() AS local_writes, data_version FROM pragma_data_version',
    ).get());
    const previous = cache.get(db);
    if (previous && previous.version === version && !db.isTransaction) return previous.result;
    function* documents() {
      const lookup = db.prepare('SELECT v FROM kv WHERE k = ?');
      const read = (key: string) => {
        const row = lookup.get(key);
        return row ? decode(String(row.v)) : undefined;
      };
      for (const row of db.prepare(query).iterate(...patterns)) {
        const key = String(row.k);
        const value = decode(String(row.v));
        yield* projectMediaRecords(key, value);
        yield* draftMediaRecords(key, value, read);
      }
    }
    const result = scan(documents());
    if (!db.isTransaction) cache.set(db, { version, result });
    return result;
  };
}

/** Single key read (equivalent of readEntryFile). */
export async function sqliteReadEntry(key: string): Promise<StoredEntryValue> {
  const row = requireDatabase().prepare('SELECT v FROM kv WHERE k = ?').get(key) as
    | { v: string }
    | undefined;
  return row ? { found: true, value: decode(row.v) } : { found: false };
}

/** Single key write (equivalent of writeStoredEntry). */
export async function sqliteWriteEntry(key: string, value: unknown): Promise<void> {
  requireDatabase()
    .prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
    .run(key, encode(value));
}

/** Full replace in one transaction (equivalent of writeEntries). */
export async function sqliteWriteAll(entries: Record<string, unknown>): Promise<void> {
  const db = requireDatabase();
  const stmt = db.prepare(
    'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
  );
  db.exec('BEGIN');
  try {
    for (const [key, value] of Object.entries(entries)) stmt.run(key, encode(value));
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Single key delete (equivalent of durableRemove(entryPath)). */
export async function sqliteDeleteEntry(key: string): Promise<void> {
  requireDatabase().prepare('DELETE FROM kv WHERE k = ?').run(key);
}

/** Remove every key whose parsed owning project id matches exactly. */
export async function sqliteDeleteProjectEntries(projectId: string): Promise<void> {
  const db = requireDatabase();
  db.exec('BEGIN IMMEDIATE');
  try {
    const rows = db.prepare('SELECT k FROM kv').all() as Array<{ k: string }>;
    const remove = db.prepare('DELETE FROM kv WHERE k = ?');
    for (const row of rows) {
      if (projectIdFromProjectStoreKey(row.k) === projectId) remove.run(row.k);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
