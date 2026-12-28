// This module is also used at desktop bootstrap, before runtime-profile loads.
import type { BigIntStats } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

export function mediaFileStamp(file: BigIntStats): string {
  return [file.dev, file.ino, file.size, file.mtimeNs].join('-');
}

/** Shared reference checks and queue keys must agree on Windows aliases. */
export function uploadMutationKey(name: string): string {
  return process.platform === 'win32' ? name.replace(/[. ]+$/u, '').toUpperCase() : name;
}

export interface VerifiedMediaCopy {
  name: string;
  before: string;
  after: string;
}

// Outside kv and shared_bins: neither a project import nor a catalog update
// can claim that an arbitrary physical file is a copy of a licensed version.
export function ensureMediaStamps(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS media_relocation_stamps (
    name TEXT NOT NULL, physical TEXT NOT NULL, original TEXT NOT NULL,
    PRIMARY KEY(name, physical)
  ) WITHOUT ROWID`);
}

export function mediaStampLookup(db: DatabaseSync) {
  const query = db.prepare('SELECT original FROM media_relocation_stamps WHERE name=? AND physical=?');
  return (name: string, physical: string): string => {
    const row = query.get(uploadMutationKey(name), physical);
    return row ? String(row.original) : physical;
  };
}

/** Inherit only the actual copy's source identity. A pre-move replacement
 * has a different stamp and therefore cannot acquire the old license. */
export function recordMediaCopies(db: DatabaseSync, copies: readonly VerifiedMediaCopy[]): void {
  db.exec('BEGIN IMMEDIATE');
  ensureMediaStamps(db);
  const original = mediaStampLookup(db);
  const insert = db.prepare('INSERT OR REPLACE INTO media_relocation_stamps(name,physical,original) VALUES(?,?,?)');
  for (const { name, before, after } of copies) {
    insert.run(uploadMutationKey(name), after, original(name, before));
  }
  db.exec('COMMIT');
}
