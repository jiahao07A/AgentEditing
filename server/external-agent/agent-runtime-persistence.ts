import {
  configureSharedKvBackend,
  type SharedKvBackend,
} from '../../src/persist/sharedKv.ts';
import {
  writeAgentRuntime,
  deleteStoredEntry,
  getStoredEntry,
  readStore,
  setStoredEntry,
  updateStoredAgentRunLease,
  withSerializedProjectStore,
} from '../plugins/project-store.ts';

const PROJECT_STORE_AGENT_RUNTIME_BACKEND: SharedKvBackend = {
  async get<T>(key: string): Promise<T | undefined> {
    const entry = await getStoredEntry(key);
    return entry.found ? entry.value as T : undefined;
  },
  set: setStoredEntry,
  delete: deleteStoredEntry,
  async keys(): Promise<string[]> {
    return Object.keys((await readStore()).entries);
  },
  writeAgentRuntime,
  updateAgentRunLease: (input) => updateStoredAgentRunLease({
    ...input,
    allowOfflineServerTakeover: true,
  }),
  mutateVersionList: (key, update) => withSerializedProjectStore(async (store) => {
    const { result, next } = update((await store.readEntry(key)).value);
    if (next !== undefined) await store.writeEntry(key, next);
    return result;
  }),
};

let offlineAgentRuntimeBackend = PROJECT_STORE_AGENT_RUNTIME_BACKEND;

export function configureOfflineAgentRuntimeBackend(backend: SharedKvBackend): void {
  offlineAgentRuntimeBackend = backend;
  configureSharedKvBackend(backend);
}

export function activateOfflineAgentRuntimeBackend(): void {
  configureSharedKvBackend(offlineAgentRuntimeBackend);
}
