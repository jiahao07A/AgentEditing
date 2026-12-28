import type {
  ProjectDocumentMutationResponse, ProjectStoreMutationResponse, ProjectStoreRequest,
} from '../../shared/project-store-transport';
import { projectStoreRemoteAvailable, requestProjectStore } from './projectStoreTransport';
import { PROJECT_MEDIA_PREFIXES, projectMediaRecords } from '../../shared/project-store-validation';
import { agentSessionGenerationKey } from '../../shared/agent-session-generation';
import type { StoreSnapshot } from './sharedKvRecovery';
import { injectedBackend, localGet, localKeys } from './sharedKvLocal';
import { DRAFT_RUNTIME_PREFIXES, indexedDraftKeys } from '../../shared/agent-draft-media';
import { localEntries, locallyPendingKeys, MIGRATION_KEY, PENDING_KEYS_KEY } from './sharedKvPending';

export interface EntryResponse {
  found: boolean;
  value?: unknown;
  versionRevision?: string | null;
}
type DocumentWrite = Extract<ProjectStoreRequest, { operation: 'project-document-write' }>;
type RuntimeWrite = Extract<ProjectStoreRequest, { operation: 'agent-runtime-write' | 'agent-run-lease' }>;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function validSnapshot(value: unknown): value is StoreSnapshot {
  return isRecord(value) && value.version === 1 && isRecord(value.entries);
}

export async function requestSnapshot(): Promise<StoreSnapshot> {
  const value = await requestProjectStore({ operation: 'snapshot' });
  if (!validSnapshot(value)) throw new Error('invalid project store response');
  return value;
}

/** Destructive decisions must never consume the dashboard's degraded cache. */
export async function readCleanupSnapshot(): Promise<Record<string, unknown>> {
  if (injectedBackend || !projectStoreRemoteAvailable()) {
    const entries: Record<string, unknown> = {};
    const prefixes = [...PROJECT_MEDIA_PREFIXES, ...DRAFT_RUNTIME_PREFIXES, 'agent-session-generation:'];
    for (const key of await localKeys()) {
      if (prefixes.some(prefix => key.startsWith(prefix))) entries[key] = await localGet(key);
    }
    for (const [key, value] of Object.entries(entries)) {
      if (!DRAFT_RUNTIME_PREFIXES.some(prefix => key.startsWith(prefix))) continue;
      const session = entries[agentSessionGenerationKey(key.split(':')[1]!)];
      for (const { artifactKey } of indexedDraftKeys(key, value, session)) {
        entries[artifactKey] = await localGet(artifactKey);
      }
    }
    return entries;
  }
  const pending = await localGet<unknown>(PENDING_KEYS_KEY);
  if (locallyPendingKeys.size || (pending !== undefined && (!Array.isArray(pending) || pending.length))) {
    throw new Error('本地修改尚未同步，请先同步工程库。');
  }
  if (!await localGet<boolean>(MIGRATION_KEY)) {
    const local = await localEntries();
    if (Object.entries(local).some(([key, value]) => projectMediaRecords(key, value).length > 0
        || DRAFT_RUNTIME_PREFIXES.some(prefix => key.startsWith(prefix)))) {
      throw new Error('本地工程尚未迁移，请先同步工程库。');
    }
  }
  const { entries } = await requestSnapshot();
  if (entries.projects !== undefined && (!Array.isArray(entries.projects)
    || entries.projects.some(meta => !isRecord(meta) || typeof meta.id !== 'string'
      || !Object.hasOwn(entries, 'project:' + meta.id)))) {
    throw new Error('工程索引与正文不完整，已停止清理。');
  }
  return entries;
}

export async function requestMerge(
  entries: Record<string, unknown>, documentKeys: readonly string[] = [],
): Promise<StoreSnapshot> {
  const value = await requestProjectStore({ operation: 'merge', entries });
  if (!validSnapshot(value)) throw new Error('invalid project store response');
  // HTTP merge returns only the index. Confirm submitted pending bodies through
  // entry reads before acknowledging them; ordinary bootstrap adds no reads.
  const confirmed = { ...value.entries };
  for (const key of documentKeys) {
    const entry = await requestEntry(key);
    if (entry.found) confirmed[key] = entry.value;
    else delete confirmed[key];
  }
  return { ...value, entries: confirmed };
}

export async function requestEntry(key: string): Promise<EntryResponse> {
  const value = await requestProjectStore({ operation: 'entry', key });
  if (!('found' in value) || typeof value.found !== 'boolean') {
    throw new Error('invalid project index response');
  }
  return value;
}

export function validMutationResponse(value: unknown): value is ProjectStoreMutationResponse {
  return isRecord(value)
    && typeof value.accepted === 'boolean'
    && typeof value.found === 'boolean'
    && (!value.found || Object.hasOwn(value, 'value'));
}

function validProjectDocumentMutation(value: unknown): value is ProjectDocumentMutationResponse {
  if (!isRecord(value) || !validMutationResponse(value)) return false;
  const currentRevision = value.currentRevision;
  const ownershipEpoch = value.ownershipEpoch;
  return (currentRevision === undefined || typeof currentRevision === 'string')
    && (ownershipEpoch === undefined
      || (typeof ownershipEpoch === 'number' && Number.isSafeInteger(ownershipEpoch) && ownershipEpoch >= 1));
}

export async function requestProjectDocumentMutation(request: DocumentWrite): Promise<ProjectDocumentMutationResponse> {
  const value = await requestProjectStore(request);
  if (!validProjectDocumentMutation(value)) throw new Error('invalid project document mutation response');
  return value;
}

export async function requestMutation(request: RuntimeWrite): Promise<ProjectStoreMutationResponse> {
  const value = await requestProjectStore(request);
  if (!validMutationResponse(value)) throw new Error('invalid project store mutation response');
  return value;
}
