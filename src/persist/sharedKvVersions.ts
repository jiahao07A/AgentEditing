import type { ProjectStoreMutationResponse } from '../../shared/project-store-transport';
import { projectStoreRemoteAvailable, requestProjectStore } from './projectStoreTransport';
import { injectedBackend, localGet, localMutateVersionList, type VersionListUpdate } from './sharedKvLocal';
import { locallyPendingKeys, markPendingKey } from './sharedKvPending';
import { requestEntry, validMutationResponse } from './sharedKvRequests';

export function createVersionListOperations(
  ready: () => Promise<void>,
  cacheMutation: (key: string, result: ProjectStoreMutationResponse) => Promise<void>,
) {
  const canSync = (): boolean => !injectedBackend && projectStoreRemoteAvailable();

  /** Raw rollback histories include references used by destructive media collection. */
  async function kvReadVersionList(key: string): Promise<unknown> {
    await ready();
    if (!canSync()) return localGet(key);
    if (locallyPendingKeys.has(key)) throw new Error('旧版本记录尚未同步，请重新连接共享工程库。');
    const entry = await requestEntry(key);
    await cacheMutation(key, { ...entry, accepted: true });
    return entry.value;
  }

  /** Reapply a version-history mutation to the authoritative entry after any conflict. */
  async function kvMutateVersionList<T>(key: string, update: VersionListUpdate<T>): Promise<T> {
    if (!key.startsWith('versions:')) throw new Error('invalid version history key');
    const updateHistory: VersionListUpdate<T> = (current) => {
      if (current !== undefined && !Array.isArray(current)) {
        throw new Error('版本历史格式无法读取，已保留原始记录。');
      }
      return update(current);
    };
    await ready();
    if (!canSync()) {
      let changed = false;
      const result = await localMutateVersionList(key, (current) => {
        const change = updateHistory(current);
        changed = change.next !== undefined;
        return change;
      });
      if (!injectedBackend && changed) await markPendingKey(key);
      return result;
    }
    // A local-only fallback would replay stale version arrays during bootstrap.
    // For a shared library, a failed authoritative write must remain a failure.
    if (locallyPendingKeys.has(key)) throw new Error('旧版本记录尚未同步，请重新连接共享工程库。');
    for (let attempt = 0; attempt < 8; attempt++) {
      const entry = await requestEntry(key);
      const revision = entry.versionRevision;
      if ((entry.found && typeof revision !== 'string')
        || (!entry.found && revision !== null) || revision === undefined) throw new Error('invalid version history revision');
      const { result, next } = updateHistory(entry.value);
      if (next === undefined) {
        await cacheMutation(key, { ...entry, accepted: true });
        return result;
      }
      const response = await requestProjectStore({ operation: 'version-list-write', key,
        expectedRevision: revision, value: next });
      if (!validMutationResponse(response)) throw new Error('invalid version history mutation response');
      if (!response.accepted) continue;
      await cacheMutation(key, response);
      return result;
    }
    throw new Error('版本历史已被其他窗口更新，请稍后重试。');
  }

  return { kvReadVersionList, kvMutateVersionList };
}
