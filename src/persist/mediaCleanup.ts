// Asset reference inventory and cleaning. Solve two things:
// ① When deleting a project, cascade delete assets - but only delete files that are "no longer referenced by other projects" (copied project sharing
// Assets with the same name, reference counting ensures that they are not accidentally killed);
// ② Unowned asset cleaning - test/deleted project files left in /media/uploads/, click "All Project Documents"
// (Including soft deletion, which can be restored and counted as a reference) Find out the reference set and delete it after confirmation.
// Disk deletion goes through DELETE /upload (single segment security name on the server side); IDB media cache is cleared synchronously.
// R2 cloud objects are deliberately not moved: local deletion is reversible (it can still be retrieved when returning to the source).
import { deleteMediaBlob } from './mediaBlobStore';
import { readBins } from '../media/shared/client';
import { readCleanupPacks } from '../plugins/store';
import { migrateProjectDoc, purgeProject } from './projectStore';
import { readCleanupSnapshot } from './sharedKvRequests';
import { collectUploadSrcs, rawUploadSrcs } from './projectTransfer';
import { derivedMediaSuffix, possibleMediaOriginal, uploadFileStem } from '../../shared/derived-media';
import { projectIdFromProjectStoreKey, projectMediaRecords } from '../../shared/project-store-validation';
import { draftMediaRecords } from '../../shared/agent-draft-media';

const MEDIA_PREFIX = '/media/uploads/';

export interface UploadFileInfo {
  name: string;
  bytes: number;
  mtimeMs: number;
}
export interface UnreferencedSourceCandidate extends UploadFileInfo {
  kind: 'unreferenced-source';
  autoDelete: false;
}

/** Disk list (server scans the upload directory; dev has the same API as the desktop). */
export async function listUploadFiles(): Promise<UploadFileInfo[]> {
  const res = await fetch('/upload/list');
  if (!res.ok) throw new Error(`/upload/list → HTTP ${res.status}`);
  const body = (await res.json()) as { files?: UploadFileInfo[] };
  if (!Array.isArray(body.files)) throw new Error('无法读取完整的素材列表。');
  return body.files;
}

// Preserve complete paths even when a future record contains spaces or escaped names.
function collectRawRefs(raw: unknown, refs: Set<string>): void {
  for (const src of rawUploadSrcs(raw)) refs.add(src);
  JSON.stringify(raw, (_key, value: unknown) => {
    if (typeof value === 'string' && value.startsWith(MEDIA_PREFIX)) {
      const path = value.split(/[?#]/u)[0];
      refs.add(path);
      refs.add(decodeURIComponent(path));
    }
    return value;
  });
}

/** Union of all references = project document (one ID can be excluded - the deleted project itself is excluded during cascade deletion)
 * ∪ Upload the LUT cube with the extension package installed (the reference is recorded in the shared extension storage, not in the project document. If it is missed, it will be accidentally killed).*/
export async function collectAllUploadRefs(excludeId?: string): Promise<Set<string>> {
  const refs = new Set<string>();
  const [bins, entries, packs] = await Promise.all([readBins(), readCleanupSnapshot(), readCleanupPacks()]);
  for (const { asset } of bins.sources) refs.add(decodeURIComponent(asset.src));
  // Include unindexed projects, detached histories and unreadable future records.
  for (const [key, value] of Object.entries(entries)) {
    if (excludeId && projectIdFromProjectStoreKey(key) === excludeId) continue;
    for (const raw of draftMediaRecords(key, value, id => entries[id])) collectRawRefs(raw, refs);
    for (const raw of projectMediaRecords(key, value)) {
      if (raw == null) throw new Error('工程或版本记录缺失，已停止清理。');
      collectRawRefs(raw, refs);
      const records = key.startsWith('versions:') && Array.isArray(raw) ? raw.map(version => version?.doc) : [raw];
      for (const record of records) {
        const doc = migrateProjectDoc(record);
        if (doc) for (const src of collectUploadSrcs(doc)) refs.add(src);
      }
    }
  }
  collectRawRefs(packs, refs);
  return refs;
}

// Retain ambiguous aliases when the browser cannot know the volume's case rules.
const referenceKey = (src: string) => src.replace(/[. ]+$/u, '').toUpperCase();

function referencedUploads(refs: Set<string>) {
  const names = new Set<string>();
  const derivatives = new Map<string, string[]>();
  for (const src of refs) {
    if (!src.startsWith(MEDIA_PREFIX)) continue;
    const name = referenceKey(src.slice(MEDIA_PREFIX.length));
    names.add(name);
    const suffix = derivedMediaSuffix(name);
    if (!suffix) continue;
    const stem = name.slice(0, -suffix.length);
    const matches = derivatives.get(stem) ?? [];
    matches.push(name);
    derivatives.set(stem, matches);
  }
  return (name: string) => {
    const key = referenceKey(name);
    return names.has(key) || derivatives.get(uploadFileStem(key))?.some(derived => possibleMediaOriginal(derived, key)) === true;
  };
}

/** Pure function: disk list − reference set = no owner file.*/
export function unreferencedOf(files: UploadFileInfo[], refs: Set<string>): UploadFileInfo[] {
  const isReferenced = referencedUploads(refs);
  return files.filter(f => !isReferenced(f.name));
}

/** A late owner can still claim the file after the last client snapshot. */
async function deleteConfirmedUpload(name: string): Promise<'deleted' | 'referenced' | 'failed'> {
  const res = await fetch(`/upload?name=${encodeURIComponent(name)}`, {
    method: 'DELETE',
  });
  // Only drop the browser cache copy once the server confirms the disk file is
  // gone. Deleting it after a rejected DELETE would remove one of the three
  // fallback layers while the file itself still exists.
  if (!res.ok) return res.status === 409 ? 'referenced' : 'failed';
  await deleteMediaBlob(MEDIA_PREFIX + name).catch(() => {});
  return 'deleted';
}

/** A selection may be stale by the time the user confirms it. */
export async function deleteSelectedUploads(names: readonly string[]) {
  const isReferenced = referencedUploads(await collectAllUploadRefs());
  const counts = { deleted: 0, referenced: 0, failed: 0 };
  for (const name of names) {
    const outcome = isReferenced(name) ? 'referenced' : await deleteConfirmedUpload(name).catch(() => 'failed' as const);
    counts[outcome]++;
  }
  return counts;
}

export interface CleanupScan {
  /** Backward-compatible candidate list used by the existing confirmation dialog. */
  files: UnreferencedSourceCandidate[];
  sourceCandidates: UnreferencedSourceCandidate[];
}

/** Inventory only. An unindexed document can be a project under creation. */
export async function scanUnreferenced(): Promise<CleanupScan> {
  const [files, refs] = await Promise.all([listUploadFiles(), collectAllUploadRefs()]);
  const sourceCandidates = unreferencedOf(files, refs).map((file) => ({
    ...file,
    kind: 'unreferenced-source' as const,
    autoDelete: false as const,
  }));
  return { files: sourceCandidates, sourceCandidates };
}

/** Delete the project + cascade to delete its exclusive assets (reserved assets that are also referenced by other projects).*/
export async function purgeProjectCascade(id: string): Promise<{ filesDeleted: number }> {
  const entries = await readCleanupSnapshot();
  const doc = migrateProjectDoc(entries['project:' + id]);
  const own = doc ? collectUploadSrcs(doc) : [];
  await purgeProject(id);
  let filesDeleted = 0;
  if (own.length) {
    let isReferenced: ReturnType<typeof referencedUploads>;
    try {
      isReferenced = referencedUploads(await collectAllUploadRefs());
    } catch (error) {
      throw new Error('工程已删除，无法核实其他工程的素材引用，已保留素材。', { cause: error });
    }
    for (const src of own) {
      const name = src.slice(MEDIA_PREFIX.length);
      if (isReferenced(name)) continue;
      if (await deleteConfirmedUpload(name) === 'deleted') filesDeleted += 1;
    }
  }
  return { filesDeleted };
}
