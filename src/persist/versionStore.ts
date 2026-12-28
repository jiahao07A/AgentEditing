// Version history (/api/versions): List of named snapshots saved by project, reused during recovery
// migrateProjectDoc verification. Share native server KV with projectStore.
import { completedImportSnapshot, hasTemporaryMedia, migrateProjectDoc } from './projectStore';
import { kvReadVersionList, kvMutateVersionList } from './sharedKv';
import { partitionRecords, withPreservedRecords } from './recordPartition';
import type { ProjectDoc } from '../editor/types';

const versionsKey = (projectId: string) => `versions:${projectId}`;
export const MAX_AUTOMATIC_VERSIONS = 30;
const mutationQueues = new Map<string, Promise<unknown>>();

export interface ProjectVersion {
  id: string;
  name: string;
  createdAt: number;
  automatic?: boolean;
  doc: ProjectDoc;
  broll?: { task: string; before: string; after: string; shots: string[] };
}

// Boundary verification: Persistent data is not trustworthy and should be verified before use (id/name/createdAt + doc is regulated by migrateProjectDoc).
function toValidVersion(v: unknown): ProjectVersion | null {
  if (!v || typeof v !== 'object') return null;
  const raw = v as Partial<ProjectVersion>;
  if (typeof raw.id !== 'string' || typeof raw.name !== 'string' || typeof raw.createdAt !== 'number') return null;
  const doc = migrateProjectDoc(raw.doc);
  if (!doc) return null;
  return {
    // Unknown envelope fields pass through; only validated ones are replaced.
    ...raw,
    id: raw.id,
    name: raw.name,
    createdAt: raw.createdAt,
    automatic: raw.automatic === true,
    doc,
  };
}

/** Readable snapshots plus the entries this build cannot parse — a snapshot
 * written by a NEWER build reads as unparsable here, and the 30s automatic
 * save would otherwise erase it within minutes. */
async function readPartitioned(projectId: string) {
  return partitionRecords(await kvReadVersionList(versionsKey(projectId)), toValidVersion);
}

async function readAll(projectId: string): Promise<ProjectVersion[]> {
  return (await readPartitioned(projectId)).valid;
}

/** Raw snapshots for conservative media-reference collection, including unreadable versions.
 * Unlike the display list, this read does not swallow storage errors. */
export function loadRawVersions(projectId: string): Promise<unknown> {
  return kvReadVersionList(versionsKey(projectId));
}

/** All snapshots of the project, latest first. An empty array is returned on any failure (persistent data is not trusted).*/
export async function listVersions(projectId: string): Promise<ProjectVersion[]> {
  try {
    return (await readAll(projectId)).sort((a, b) => b.createdAt - a.createdAt);
  } catch {
    return [];
  }
}

const newId = () =>
  (typeof crypto !== 'undefined' && crypto.randomUUID)
    ? crypto.randomUUID()
    : `v_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`;

function sameDocument(left: ProjectDoc, right: ProjectDoc): boolean {
  const normalizedLeft = migrateProjectDoc(left);
  const normalizedRight = migrateProjectDoc(right);
  return normalizedLeft !== null
    && normalizedRight !== null
    && JSON.stringify(normalizedLeft) === JSON.stringify(normalizedRight);
}
function serializeMutation<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
  const previous = mutationQueues.get(projectId) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(operation);
  mutationQueues.set(projectId, current);
  return current.finally(() => {
    if (mutationQueues.get(projectId) === current) mutationQueues.delete(projectId);
  });
}

function createVersion(
  name: string,
  doc: ProjectDoc,
  automatic: boolean,
  broll?: ProjectVersion['broll'],
): ProjectVersion {
  if (hasTemporaryMedia(doc)) throw new Error('素材尚未导入完成，请稍后重试。');
  return {
    id: newId(),
    name: name.trim() || (automatic ? '自动保存' : '未命名版本'),
    createdAt: Date.now(),
    automatic,
    ...(broll ? { broll } : {}),
    doc,
  };
}

function appendVersion(raw: unknown, version: ProjectVersion) {
  const { valid, opaque } = partitionRecords(raw, toValidVersion);
  const next = [version, ...valid];
  const retainedAutomaticIds = new Set(
    next.filter((item) => item.automatic).sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, MAX_AUTOMATIC_VERSIONS).map((item) => item.id),
  );
  return { result: version, next: withPreservedRecords(
    next.filter((item) => !item.automatic || retainedAutomaticIds.has(item.id)), opaque,
  ) };
}

/** Save the current project document as a named snapshot (pre-insert, latest first).*/
export function saveVersion(projectId: string, name: string, doc: ProjectDoc): Promise<ProjectVersion> {
  return serializeMutation(projectId, () => {
    const version = createVersion(name, doc, false);
    return kvMutateVersionList(versionsKey(projectId), (raw) => appendVersion(raw, version));
  });
}

/** The receipt and undo snapshot share a single durable write. */
export function prepareBrollVersion(
  projectId: string, doc: ProjectDoc, record: NonNullable<ProjectVersion['broll']>, retryVersion?: string,
) {
  return serializeMutation(projectId, async () => {
    const name = '口播配片前 · ' + record.shots.join('、');
    return kvMutateVersionList(versionsKey(projectId), (raw) => {
      const { valid, opaque } = partitionRecords(raw, toValidVersion);
      const prior = valid.find(v => v.broll?.task === record.task);
      if (!prior) return appendVersion(raw, createVersion(name, doc, true, record));
      if (prior.broll?.before !== record.before) throw Error('本次任务的回撤基线已改变');
      if (prior.broll.after === record.after) return { result: prior };
      if (prior.id !== retryVersion || !sameDocument(prior.doc, doc))
        throw Error('本次任务已有其他提交记录，请核对工程');
      // Only a verified no-write can re-use a checkpoint with a different selection.
      const updated = { ...prior, broll: record, name };
      return { result: updated, next: withPreservedRecords(
        valid.map((item) => item === prior ? updated : item), opaque,
      ) };
    });
  });
}

/** Save a deduplicated automatic snapshot while preserving every manual version. */
export function saveAutomaticVersion(
  projectId: string,
  name: string,
  doc: ProjectDoc,
  options?: { includeCompletedImports: boolean },
): Promise<ProjectVersion | null> {
  return serializeMutation(projectId, async () => {
    // Keep completed imports in periodic snapshots during long batches.
    // Never strip an asset referenced by the timeline or an Agent rollback point.
    if (hasTemporaryMedia(doc)) {
      if (!options?.includeCompletedImports) return null;
      const snapshot = completedImportSnapshot(doc);
      if (!snapshot) return null;
      doc = snapshot;
    }
    const version = createVersion(name, doc, true);
    return kvMutateVersionList<ProjectVersion | null>(versionsKey(projectId), (raw) => {
      const latest = partitionRecords(raw, toValidVersion).valid.sort((a, b) => b.createdAt - a.createdAt)[0];
      if (latest && sameDocument(latest.doc, doc)) return { result: null };
      return appendVersion(raw, version);
    });
  });
}

export function deleteVersion(projectId: string, id: string): Promise<void> {
  return serializeMutation(projectId, () => kvMutateVersionList(versionsKey(projectId), (raw) => {
    const { valid, opaque } = partitionRecords(raw, toValidVersion);
    return { result: undefined, next: withPreservedRecords(valid.filter((v) => v.id !== id), opaque) };
  }));
}
