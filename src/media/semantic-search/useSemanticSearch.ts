import { LARGE_SCOPE_PREFIX, projectOfScope } from '../../../shared/vector-inference-contract';
import {
  useCallback, useEffect, useMemo, useRef, useState,
  type Dispatch, type MutableRefObject, type SetStateAction,
} from 'react';
import type { MediaAsset } from '../../editor/types';
import { sourceRevisionOf } from '../../editor/mediaSourceRevision';
import { isSemanticMedia } from './mediaFrames';
import { type IndexProgress, indexHealth, pendingIndexAssets, syncCachedAssets, indexSemanticAssets, isAbortError, loadWithFallback } from './semanticOperations';
import { checkStagingSlot, commitIndex, hasPendingSlot, otherSlot, pendingPolicy, prepareSupplement, selectSemanticModel } from './semanticSelection';
import { beginRebuild, publishAfterRetry, verifiedAssets } from './prepareSemanticModel';
import { SemanticClient, scanDuplicates } from './semanticClient';
import { scopedAssets, visualSegments, type SearchScope, type SearchFilters } from './segmentQuery';
import { readSamplingConfig, samplingKey, slotPolicy, slotSamplingConfig } from './samplingConfig';
import { spokenMediaSearchHits, type SpokenMediaSearchHit } from '../searchMedia';
import { hybridSearchRemote, pruneSemanticVectors, readFreshVectors } from './vectorStore';
import { cancelModelPackInstall, installModelPack } from '../../../shared/model-packs/client';
import { useVisualModelPacks } from './useVisualModelPacks';
import type { ModelPackId } from '../../../shared/model-packs/catalog';
import {
  MAX_SEMANTIC_QUERY_LENGTH,
  type DuplicateMatch, type HybridTextHit, type SemanticDevice, type SemanticMatch, type SemanticVectorRecord,
} from './types';

export type SemanticStatus = 'idle' | 'loading' | 'ready' | 'indexing' | 'searching' | 'error';

export interface SemanticSearchState {
  status: SemanticStatus;
  device: SemanticDevice | null;
  modelProgress?: number;
  detail?: IndexProgress['detail'];
  indexedAssets: number;
  totalAssets: number;
  skippedAssets: number;
  partial?: boolean;
  fallbackCount?: number;
  retryCount?: number;
  syncCount?: number;
  cachePartial?: boolean;
  spoken: SpokenMediaSearchHit[];
  matches: SemanticMatch[];
  textHits: HybridTextHit[];
  duplicates: DuplicateMatch[];
  error: string | null;
  checkingDuplicates?: boolean;
  rebuildError?: string;
  packAction?: 'install' | 'cancel';
  packError?: string;
}

const initialState: SemanticSearchState = {
  status: 'idle', device: null, indexedAssets: 0, totalAssets: 0, skippedAssets: 0,
  partial: false, matches: [], spoken: [], textHits: [], duplicates: [], error: null,
};

const preferredDevice = (): SemanticDevice => ('gpu' in navigator ? 'webgpu' : 'wasm');
type StateSetter = Dispatch<SetStateAction<SemanticSearchState>>;
interface SemanticSnapshot { scopeId: string; assets: MediaAsset[] }
type SnapshotRef = MutableRefObject<SemanticSnapshot>;

export function useSemanticSearch(scopeId: string, assets: MediaAsset[], fps = 30) {
  const packId: ModelPackId = scopeId.startsWith(LARGE_SCOPE_PREFIX) ? 'visual-semantics-large' : 'visual-semantics-lite';
  const lifecycle = useSemanticLifecycle(scopeId, assets);
  const index = useIndexSemantic(scopeId, assets, lifecycle, lifecycle.refresh, fps);
  const startEnable = useEnableSemantic(lifecycle.client, lifecycle.operation, lifecycle.setState, lifecycle.refresh);
  const enable = useCallback(async () => {
    const ready = await startEnable();
    if (ready && lifecycle.modelChanged.current) {
      lifecycle.modelChanged.current = false;
      await index();
    }
  }, [index, lifecycle.modelChanged, startEnable]);

  const packStatus = lifecycle.state.status;
  const previous = useRef({ scopeId, packId, packStatus });
  useEffect(() => {
    const last = previous.current;
    previous.current = { scopeId, packId, packStatus };
    if (last.scopeId !== scopeId && last.packId === packId && last.packStatus === 'indexing') {
      void enable();
    }
  }, [scopeId, packId, packStatus, enable]);
  const offline = packStatus === 'idle' || packStatus === 'error';
  const catalog = useVisualModelPacks(offline ? scopeId : null);
  const pack = catalog.packs.find(p => p.id === packId);
  const { packAction, packError } = lifecycle.state;
  const catalogError = catalog.error || (!pack && catalog.packs.length ? 'Missing model: ' + packId : '');
  const installation = useRef(0);
  const autoEnable = useRef(false);
  useEffect(() => () => { installation.current++; autoEnable.current = false; }, [scopeId]);
  useEffect(() => {
    if (!offline || packAction || !pack || catalog.error) return;
    if (packId === 'visual-semantics-large' && (pack.status === 'absent' || pack.status === 'error')) {
      selectSemanticModel(projectOfScope(scopeId), false);
      return;
    }
    if (!autoEnable.current || pack.status === 'downloading') return;
    autoEnable.current = false;
    if (pack.status === 'installed') void enable();
  }, [pack, packAction, packId, scopeId, enable, offline, catalog.error]);

  const changeDownload = async (action: 'install' | 'cancel') => {
    const ticket = ++installation.current;
    autoEnable.current = action === 'install';
    lifecycle.setState(current => ({ ...current, packAction: action, packError: undefined }));
    try {
      if (action === 'cancel') await cancelModelPackInstall(packId, {});
      else await installModelPack(packId, {});
    } catch (reason) {
      if (ticket !== installation.current) return;
      autoEnable.current = false;
      lifecycle.setState(current => ({ ...current, packError: String(reason) }));
    } finally {
      if (ticket === installation.current) lifecycle.setState(current => ({ ...current, packAction: undefined }));
    }
  };
  const queries = useSemanticQueries(
    lifecycle.client, lifecycle.snapshot, lifecycle.snapshotRef, lifecycle.setState,
  );
  const cancel = useCancelSemantic(
    lifecycle.client, lifecycle.operation, lifecycle.duplicateOperation, lifecycle.setState,
  );
  const savedPolicy = slotPolicy(lifecycle.records.current);
  // Imports can abort the first pass before a single record or refresh. Read
  // the same persisted policy that a subsequent supplement would use.
  const pending = packStatus === 'ready' || packStatus === 'searching' ? pendingPolicy(scopeId) : undefined;
  const desired = samplingKey();
  const outdated = savedPolicy === null ? 'mixed'
    : (savedPolicy !== undefined && savedPolicy !== desired) || (pending !== undefined && pending !== desired);
  const checkDuplicates = async () => {
    lifecycle.setState(current => ({ ...current, status: 'indexing', checkingDuplicates: true, detail: undefined, totalAssets: 0, error: null }));
    try {
      await lifecycle.refresh(true);
      lifecycle.setState(current => ({ ...current, status: 'ready' }));
    } catch (error) {
      if (!isAbortError(error)) setFailure(lifecycle.setState, error);
    }
  };
  return {
    large: packId === 'visual-semantics-large', backend: lifecycle.client.current.backend,
    browserCpu: lifecycle.client.current.usesBrowserCpu, checkDuplicates, outdated, state: lifecycle.state, enable,
    pack, packAction, packError, catalogError, refreshCatalog: catalog.refresh, changeDownload, index,
    cancel: () => { queries.invalidate(); cancel(); }, ...queries,
  };
}

interface SemanticRuntime {
  client: MutableRefObject<SemanticClient>;
  operation: MutableRefObject<AbortController | null>;
  duplicateOperation: MutableRefObject<AbortController | null>;
  records: MutableRefObject<SemanticVectorRecord[]>;
  modelChanged: MutableRefObject<boolean>;
  setState: StateSetter;
}

function useSemanticLifecycle(scopeId: string, assets: MediaAsset[]) {
  const [state, setState] = useState<SemanticSearchState>(initialState);
  const client = useRef<SemanticClient | null>(null);
  const operation = useRef<AbortController | null>(null);
  const duplicateOperation = useRef<AbortController | null>(null);
  const records = useRef<SemanticVectorRecord[]>([]);
  const modelChanged = useRef(false);
  if (client.current === null) client.current = SemanticClient.forScope(scopeId);
  const runtime = useMemo<SemanticRuntime>(() => ({
    client: client as MutableRefObject<SemanticClient>,
    operation, duplicateOperation, records, modelChanged, setState,
  }), [client, duplicateOperation, modelChanged, operation, records, setState]);
  const snapshot = useMemo<SemanticSnapshot>(() => ({ scopeId, assets }), [scopeId, assets]);
  // Searching needs live metadata. Indexing only depends on the source bytes and representation.
  const identity = useMemo(() => JSON.stringify([scopeId, assets.map(a =>
    [a.id, a.kind, a.src, a.durationInFrames, sourceRevisionOf(a)])]), [scopeId, assets]);
  const indexSnapshot = useRef({ identity, snapshot });
  if (indexSnapshot.current.identity !== identity) indexSnapshot.current = { identity, snapshot };
  const indexRef = useRef(snapshot);
  indexRef.current = indexSnapshot.current.snapshot;
  const snapshotRef = useRef(snapshot);
  const previousScope = useRef(scopeId);
  snapshotRef.current = snapshot;
  useSemanticSnapshotEffects(scopeId, indexRef.current.assets, indexRef.current, indexRef, previousScope, runtime);
  const refresh = useSemanticRefresh(indexRef.current, indexRef, runtime);
  return { state, ...runtime, snapshot, snapshotRef, refresh };
}

function useSemanticSnapshotEffects(
  scopeId: string,
  assets: MediaAsset[],
  snapshot: SemanticSnapshot,
  snapshotRef: SnapshotRef,
  previousScope: MutableRefObject<string>,
  runtime: SemanticRuntime,
): void {
  useEffect(() => {
    runtime.operation.current?.abort();
    runtime.operation.current = null;
    runtime.duplicateOperation.current?.abort();
    runtime.duplicateOperation.current = null;
    if (previousScope.current !== scopeId) {
      previousScope.current = scopeId;
      runtime.client.current.cancel();
      runtime.client.current = SemanticClient.forScope(scopeId);
      runtime.records.current = [];
      runtime.modelChanged.current = false;
      runtime.setState(initialState);
    }
  }, [assets, previousScope, runtime, scopeId]);
  useEffect(
    () => pruneMissingAssets(
      snapshot, snapshotRef, runtime.records, runtime.modelChanged, runtime.setState, runtime.client.current.ready,
    ),
    [runtime, snapshot, snapshotRef],
  );
  useEffect(() => () => {
    runtime.operation.current?.abort();
    runtime.duplicateOperation.current?.abort();
    runtime.client.current.cancel();
  }, [runtime]);
}

function useSemanticRefresh(
  snapshot: SemanticSnapshot,
  snapshotRef: SnapshotRef,
  runtime: SemanticRuntime,
): (manual?: boolean) => Promise<void> {
  return useCallback(async (manual = false) => {
    const controller = new AbortController();
    runtime.duplicateOperation.current?.abort();
    runtime.duplicateOperation.current = controller;
    try {
      let cachePartial = false;
      const nextRecords = await readFreshVectors(snapshot.scopeId, snapshot.assets.filter(isSemanticMedia),
        () => { cachePartial = true; }, controller.signal);
      if (controller.signal.aborted || snapshotRef.current !== snapshot) throw semanticStaleResultError();
      // Keep duplicate comparison bounded independently of enhanced sampling density.
      const grouped = new Map<string, SemanticVectorRecord[]>();
      for (const r of nextRecords) {
        const group = grouped.get(r.assetId) ?? [];
        group.push(r);
        grouped.set(r.assetId, group);
      }
      const samples = [...grouped.values()].flatMap(group => {
        group.sort((a, b) => a.sampleTime - b.sampleTime);
        return group.length <= 8 ? group : Array.from({ length: 8 }, (_, i) => group[Math.round(i * (group.length - 1) / 7)]!);
      });
      const duplicates = !manual && grouped.size > 250 ? [] : await scanDuplicates(samples, controller.signal);
      if (controller.signal.aborted || snapshotRef.current !== snapshot) throw semanticStaleResultError();
      runtime.records.current = nextRecords;
      const indexedAssets = new Set(nextRecords.map((record) => record.assetId)).size;
      const health = indexHealth(nextRecords);
      if (hasPendingSlot(snapshot.scopeId)) health.syncCount ||= 1;
      runtime.setState(current => ({ ...current, indexedAssets, duplicates, ...health, cachePartial }));
    } finally {
      if (runtime.duplicateOperation.current === controller) runtime.duplicateOperation.current = null;
    }
  }, [runtime, snapshot, snapshotRef]);
}

function pruneMissingAssets(
  snapshot: SemanticSnapshot,
  snapshotRef: SnapshotRef,
  records: MutableRefObject<SemanticVectorRecord[]>,
  modelChanged: MutableRefObject<boolean>,
  setState: StateSetter,
  ready: boolean,
) {
  const revisions = new Map(snapshot.assets.map((asset) => [asset.id, sourceRevisionOf(asset)]));
  const ids = new Set(revisions.keys());
  records.current = records.current.filter((record) => (
    record.sourceRevision === revisions.get(record.assetId)
  ));
  const indexedAssets = new Set(records.current.map((record) => record.assetId)).size;
  const health = indexHealth(records.current);
  setState((current) => ({
    ...current, indexedAssets, ...health, cachePartial: false, rebuildError: undefined,
    status: ['loading', 'searching', 'indexing'].includes(current.status) ? (ready ? 'ready' : 'idle') : current.status,
    spoken: [], textHits: [],
    matches: current.matches.filter((match) => (
      match.sourceRevision === revisions.get(match.assetId)
    )),
    duplicates: current.duplicates.filter((match) => ids.has(match.leftAssetId) && ids.has(match.rightAssetId)),
  }));
  void pruneSemanticVectors(snapshot.scopeId, ids, revisions)
    .then((result) => {
      if (snapshotRef.current === snapshot) {
        modelChanged.current ||= result.staleModelRemoved || result.staleSourceRemoved;
      }
    })
    .catch((reason) => {
      if (snapshotRef.current === snapshot) setFailure(setState, reason);
    });
}

function useEnableSemantic(
  client: MutableRefObject<SemanticClient>,
  operation: MutableRefObject<AbortController | null>,
  setState: StateSetter,
  refresh: () => Promise<void>,
) {
  return useCallback(async () => {
    const controller = new AbortController();
    operation.current = controller;
    const preferred = preferredDevice();
    setState((current) => ({ ...current, status: 'loading', detail: undefined, skippedAssets: 0, device: preferred,
      modelProgress: undefined, error: null, rebuildError: undefined }));
    const load = (device: SemanticDevice, signal: AbortSignal) => loadOnDevice(client, device, signal, setState);
    let ready = false;
    try {
      await loadWithFallback(client.current, preferred, controller.signal, load);
      if (controller.signal.aborted) return false;
      await refresh();
      if (controller.signal.aborted) return false;
      setState((current) => ({ ...current, status: 'ready', modelProgress: 100 }));
      ready = true;
    } catch (reason) {
      if (!isAbortError(reason)) setFailure(setState, reason);
    } finally {
      if (operation.current === controller) operation.current = null;
    }
    return ready;
  }, [client, operation, refresh, setState]);
}

async function loadOnDevice(
  client: MutableRefObject<SemanticClient>,
  device: SemanticDevice,
  signal: AbortSignal,
  setState: StateSetter,
) {
  setState((current) => ({ ...current, device, modelProgress: undefined }));
  await client.current.load(device, (progress) => {
    if (signal.aborted) return;
    const value = progress != null && Number.isFinite(progress) && progress >= 0 && progress <= 100
      ? Math.round(progress) : undefined;
    setState(current => current.modelProgress === value ? current : { ...current, modelProgress: value });
  });
  if (signal.aborted) throw new DOMException('Model loading canceled', 'AbortError');
  setState(current => ({ ...current, modelProgress: undefined }));
}

interface SemanticLifecycle {
  client: MutableRefObject<SemanticClient>;
  operation: MutableRefObject<AbortController | null>;
  records: MutableRefObject<SemanticVectorRecord[]>;
  setState: StateSetter;
}

function useIndexSemantic(
  scopeId: string,
  assets: MediaAsset[],
  lifecycle: SemanticLifecycle,
  refresh: () => Promise<void>,
  fps: number,
) {
  return useCallback(async (rebuild = false) => {
    if (lifecycle.operation.current) return;
    const saved = rebuild ? undefined : slotPolicy(lifecycle.records.current);
    if (saved === null) return;
    const controller = new AbortController();
    lifecycle.operation.current = controller;
    const visual = assets.filter(isSemanticMedia);
    const target = rebuild ? otherSlot(scopeId) : scopeId;
    const config = slotSamplingConfig(rebuild ? undefined : pendingPolicy(scopeId) ?? saved);
    const policy = samplingKey(config);
    let pending = pendingIndexAssets(visual, lifecycle.records.current, rebuild, true);
    lifecycle.setState((current) => ({
      ...current, status: 'indexing', checkingDuplicates: false, detail: undefined,
      totalAssets: rebuild ? 0 : pending.length, indexedAssets: rebuild ? current.indexedAssets : 0,
      skippedAssets: 0, error: null, rebuildError: undefined,
    }));
    let checkingSlot = rebuild;
    try {
      const generation = rebuild ? await checkStagingSlot(target) : null;
      controller.signal.throwIfAborted();
      checkingSlot = false;
      if (rebuild) {
        const totalAssets = pending.length;
        lifecycle.setState(current => ({ ...current, totalAssets, indexedAssets: 0 }));
      }
      if (!rebuild) {
        if (pending.length) await prepareSupplement(target, policy);
        pending = await syncCachedAssets(target, pending, lifecycle.records.current, controller.signal);
        if (!controller.signal.aborted) lifecycle.setState(current => ({ ...current, totalAssets: pending.length }));
      }
      const attempt = rebuild ? beginRebuild(target, policy) : null;
      if (attempt?.resume) {
        const staged = await readFreshVectors(target, visual, undefined, controller.signal);
        controller.signal.throwIfAborted();
        const done = verifiedAssets(staged, target, policy, attempt.since);
        pending = pending.filter(asset => !done.has(asset.id));
        lifecycle.setState(current => ({ ...current, totalAssets: pending.length }));
      }
      const progress = await indexSemanticAssets(target, lifecycle.client.current, pending, controller.signal, (next) => {
        if (!controller.signal.aborted) {
          lifecycle.setState((current) => ({ ...current, detail: next.detail, indexedAssets: next.completed, skippedAssets: next.skipped }));
        }
      }, fps, config, rebuild);
      if (controller.signal.aborted) return;
      if (attempt) {
        const staged = await readFreshVectors(target, visual, undefined, controller.signal);
        const complete = verifiedAssets(staged, target, policy, attempt.since);
        controller.signal.throwIfAborted();
        if (policy !== samplingKey() || visual.some(a => !complete.has(a.id))) {
          throw new Error('Incomplete rebuild: ' + complete.size + '/' + visual.length);
        }
        await commitIndex(target, staged, false, true, generation);
        localStorage.removeItem(attempt.key);
        return;
      }
      lifecycle.setState(current => ({ ...current, detail: { stage: 'refreshing', name: '', started: Date.now() } }));
      await refresh();
      if (!controller.signal.aborted) {
        await publishAfterRetry(scopeId, lifecycle.records.current, visual.length);
        if (!controller.signal.aborted) {
          const syncCount = hasPendingSlot(scopeId) ? undefined : indexHealth(lifecycle.records.current).syncCount;
          lifecycle.setState(current => ({ ...current, status: 'ready',
            syncCount: syncCount ?? current.syncCount, detail: undefined, skippedAssets: progress.skipped }));
        }
      }
    } catch (reason) {
      if (controller.signal.aborted || isAbortError(reason)) return;
      if (checkingSlot) {
        // No media or model operation has started. Keep the existing index and retry actions available.
        const rebuildError = reason instanceof Error ? reason.message : String(reason);
        lifecycle.setState(current => ({ ...current, status: 'ready', rebuildError }));
      } else setFailure(lifecycle.setState, reason);
    } finally {
      if (lifecycle.operation.current === controller) lifecycle.operation.current = null;
    }
  }, [scopeId, assets, lifecycle, refresh, fps]);
}

function useSemanticQueries(
  client: MutableRefObject<SemanticClient>,
  snapshot: SemanticSnapshot,
  snapshotRef: SnapshotRef,
  setState: StateSetter,
) {
  const searchRequest = useRef(0);
  const reading = useRef<AbortController | null>(null);
  useEffect(() => () => { reading.current?.abort(); }, [snapshot]);

  const search = useCallback(async (text: string, scope?: SearchScope, filters: SearchFilters = {}) => {
    reading.current?.abort();
    const request = searchRequest.current + 1;
    searchRequest.current = request;
    const query = text.trim();
    if (!query || !scope) return setState((current) => ({ ...current, partial: false, matches: [], spoken: [], textHits: [],
      status: current.status === 'searching' ? 'ready' : current.status }));
    if (query.length > MAX_SEMANTIC_QUERY_LENGTH) {
      setFailure(setState, new Error('Semantic query exceeds the local limit'));
      return;
    }
    const assets = scopedAssets(snapshot.assets, scope, filters);
    const config = readSamplingConfig(snapshot.scopeId.startsWith(LARGE_SCOPE_PREFIX));
    const spoken = filters.mode === 'visual' ? [] : spokenMediaSearchHits(query, assets, config.resultLimit);
    if (filters.mode === 'spoken') {
      setState(current => ({ ...current, spoken, matches: [], textHits: [], partial: false,
        error: current.status === 'error' ? current.error : null }));
      return;
    }
    setState((current) => ({ ...current, status: 'searching', partial: false, matches: [], spoken: [], textHits: [], error: null }));
    try {
      const controller = new AbortController();
      reading.current = controller;
      let partial = false;
      const [vector, records] = await Promise.all([
        client.current.embedText(query), readFreshVectors(snapshot.scopeId, assets.filter(isSemanticMedia), () => { partial = true; }, controller.signal),
      ]);
      if (snapshotRef.current !== snapshot || searchRequest.current !== request) return;
      const matches = visualSegments(records, vector, assets, scope.fps, filters.minSeconds, undefined, config);
      const extra = filters.mode !== 'visual' && (!filters.range || filters.range === 'project')
        && assets.length === snapshot.assets.length
        ? await hybridSearchRemote(snapshot.scopeId, query) : null;
      if (snapshotRef.current !== snapshot || searchRequest.current !== request) return;
      const textHits = extra?.text.filter(h => h.kind !== 'transcript') ?? [];
      setState(current => ({ ...current, status: 'ready', partial, matches, spoken, textHits }));
    } catch (reason) {
      if (snapshotRef.current === snapshot && searchRequest.current === request && !isAbortError(reason)) {
        const status = client.current.ready ? 'ready' : 'error';
        setState(current => ({ ...current, status, spoken, error: String(reason) }));
      }
    }
  }, [client, setState, snapshot, snapshotRef]);
  return { search, invalidate: () => { reading.current?.abort(); searchRequest.current++; } };
}

function useCancelSemantic(
  client: MutableRefObject<SemanticClient>,
  operation: MutableRefObject<AbortController | null>,
  duplicateOperation: MutableRefObject<AbortController | null>,
  setState: StateSetter,
) {
  return useCallback(() => {
    operation.current?.abort();
    operation.current = null;
    duplicateOperation.current?.abort();
    duplicateOperation.current = null;
    client.current.cancel();
    setState((current) => ({
      ...current, status: 'idle', device: null, modelProgress: undefined, matches: [], spoken: [], textHits: [], error: null,
    }));
  }, [client, duplicateOperation, operation, setState]);
}

function setFailure(setState: StateSetter, reason: unknown): void {
  const error = reason instanceof Error ? reason.message : String(reason);
  setState((current) => ({ ...current, status: 'error', error }));
}

function semanticStaleResultError(): DOMException {
  return new DOMException('Semantic snapshot changed', 'AbortError');
}
