import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  getPreviewSourceMode,
  getQualityMode,
  qualityPolicy,
  shouldAutoRequestPreviewProxy,
  shouldPreferMasterPreview,
  subscribeQualityMode,
} from './qualityPolicy';
import pLimit from 'p-limit';
import type { ProjectDoc, TimelineState, TimelineItem } from '../editor/types';
import { resolveTimelineRenderPlan } from '../editor/sequenceGraph';
import { isPreviewable } from './clipPreview';

export interface PreviewProxySource {
  src: string;
  durationMs: number;
  width: number;
  height: number;
  codec: string;
  longGop: boolean;
}

export type PreviewProxyReadiness =
  | { status: 'not-needed'; reason: string }
  | { status: 'ready'; reason: string; previewSrc: string }
  | { status: 'failed'; reason: string; error: string };

export interface PreviewProxyResponse {
  source: PreviewProxySource;
  proxy: PreviewProxyReadiness;
}

export type PreviewProxyState = PreviewProxyReadiness
  | { status: 'loading'; reason: string }
  | { status: 'unavailable'; reason: string };

interface ProxyEntry {
  query: string;
  response: PreviewProxyResponse | null;
  promise: Promise<void> | null;
  controller: AbortController | null;
  listeners: Set<() => void>;
  force: boolean;
  masterFailed?: boolean;
}

const proxyEntries = new Map<string, ProxyEntry>();

function proxyQuery(src: string, sourceRevision?: string) {
  return new URLSearchParams({ src, ...(sourceRevision ? { sourceRevision } : {}) }).toString();
}

function proxyEntry(src: string, sourceRevision?: string): ProxyEntry {
  const query = proxyQuery(src, sourceRevision);
  let entry = proxyEntries.get(query);
  if (!entry) {
    entry = { query, response: null, promise: null, controller: null, listeners: new Set(), force: false };
    proxyEntries.set(query, entry);
  }
  return entry;
}

function notify(entry: ProxyEntry): void {
  for (const listener of entry.listeners) listener();
}

async function responseError(response: Response): Promise<string> {
  const body = await response.json().catch(() => null) as { error?: unknown } | null;
  return typeof body?.error === 'string' ? body.error : `preview proxy request failed (${response.status})`;
}

function failedResponse(src: string, error: unknown): PreviewProxyResponse {
  return {
    source: { src, durationMs: 0, width: 0, height: 0, codec: '', longGop: false },
    proxy: {
      status: 'failed',
      reason: 'proxy-request-failed',
      error: error instanceof Error ? error.message : String(error),
    },
  };
}

const limitPreview = pLimit(2);

async function loadProxy(src: string, force: boolean, entry: ProxyEntry): Promise<void> {
  if (entry.promise) {
    await entry.promise;
    if (force && !entry.force && entry.response?.proxy.status !== 'ready' && proxyEntries.get(entry.query) === entry) {
      await loadProxy(src, true, entry);
    }
    return;
  }
  if (entry.response && (!force || entry.response.proxy.status === 'ready')) return;
  entry.force = force;
  entry.response = null;
  notify(entry);
  const query = entry.query + (force ? '&force=1' : '');
  const controller = new AbortController();
  entry.controller = controller;
  entry.promise = limitPreview(async () => {
    controller.signal.throwIfAborted();
    const response = await fetch(`/api/preview-proxy?${query}`, { signal: controller.signal });
    if (!response.ok) throw new Error(await responseError(response));
    entry.response = await response.json() as PreviewProxyResponse;
  })
    .catch((error) => {
      if (!controller.signal.aborted) entry.response = failedResponse(src, error);
    })
    .finally(() => {
      if (entry.controller === controller) entry.controller = null;
      entry.promise = null;
      notify(entry);
    });
  await entry.promise;
}

export function requestPreviewProxy(src: string, force = false, sourceRevision?: string): Promise<void> {
  if (!isPreviewable(src)) return Promise.resolve();
  return loadProxy(src, force, proxyEntry(src, sourceRevision));
}

export function reportPreviewPlaybackFailure(
  src: string, error = 'preview media failed to play', sourceRevision?: string, proxyFailed?: boolean,
): void {
  if (!isPreviewable(src)) return;
  const entry = proxyEntry(src, sourceRevision);
  const current = stateFor(src, sourceRevision);
  if (!(proxyFailed ?? (current.status === 'ready'))) {
    // A master can fail while a perfectly good proxy is already cached.
    if (!qualityPolicy().allowPreviewProxyFallback || entry.response?.proxy.status === 'failed') return;
    entry.masterFailed = true;
    if (entry.response?.proxy.status === 'ready') notify(entry);
    else void requestPreviewProxy(src, true, sourceRevision);
    return;
  }
  if (entry.response?.proxy.status !== 'ready') return;
  entry.response = {
    ...entry.response,
    proxy: { status: 'failed', reason: 'proxy-playback-failed', error },
  };
  notify(entry);
}

export function mediaPosterUrl(src: string | undefined, sourceRevision?: string): string | undefined {
  return isPreviewable(src) ? `/api/media-poster?${proxyQuery(src, sourceRevision)}` : undefined;
}

function stateFor(src: string | undefined, sourceRevision?: string): PreviewProxyState {
  if (!isPreviewable(src)) return { status: 'unavailable', reason: 'non-local-source' };
  const entry = proxyEntries.get(proxyQuery(src, sourceRevision));
  if (shouldPreferMasterPreview() && !entry?.masterFailed) {
    return { status: 'not-needed', reason: 'preview-source-original' };
  }
  if (!entry?.response) {
    return { status: 'loading', reason: 'checking-source' };
  }
  return entry.response.proxy;
}

function subscribe(entry: ProxyEntry, listener: () => void): () => void {
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
    if (entry.listeners.size) return;
    entry.masterFailed = false;
    if (entry.promise) {
      entry.controller?.abort();
      if (proxyEntries.get(entry.query) === entry) proxyEntries.delete(entry.query);
    }
  };
}

function useQualitySnapshot() {
  // Separate stable snapshots: getSnapshot must return a cached value, or
  // useSyncExternalStore re-renders forever on every new object literal.
  const mode = useSyncExternalStore(subscribeQualityMode, getQualityMode, getQualityMode);
  const preview = useSyncExternalStore(subscribeQualityMode, getPreviewSourceMode, getPreviewSourceMode);
  return { mode, preview };
}

function videoSources(items: readonly TimelineItem[]) {
  const sources = new Map<string, string | undefined>();
  for (const item of items) {
    if (item.kind === 'video' && isPreviewable(item.src)) {
      sources.set(item.src, item.sourceRevision ?? item.sourceContentHash);
    }
  }
  return sources;
}

function useProxySources(sources: ReadonlyMap<string, string | undefined>) {
  const [revision, setRevision] = useState(0);
  const quality = useQualitySnapshot();
  const subscriptions = useRef(new Map<ProxyEntry, () => void>());
  useEffect(() => {
    const current = subscriptions.current;
    return () => {
      for (const unsubscribe of current.values()) unsubscribe();
      current.clear();
    };
  }, [quality.mode, quality.preview]);
  useEffect(() => {
    // Moving a clip creates a new items array. Keep builds alive for unchanged sources.
    const current = subscriptions.current;
    const needed = new Map([...sources].map(([src, rev]) => [proxyEntry(src, rev), src]));
    for (const [entry, unsubscribe] of current) {
      if (needed.has(entry)) continue;
      unsubscribe();
      current.delete(entry);
    }
    const bump = () => setRevision((value) => value + 1);
    for (const [entry, src] of needed) {
      if (current.has(entry)) continue;
      current.set(entry, subscribe(entry, bump));
      if (shouldAutoRequestPreviewProxy(quality.mode, quality.preview)) {
        void loadProxy(src, quality.preview === 'proxy', entry);
      }
    }
  }, [sources, quality.mode, quality.preview]);
  // Quality flips also invalidate memoized projections, even with an idle proxy cache.
  return `${quality.mode}:${quality.preview}:${revision}`;
}

function resolvePreviewSrc(src: string | undefined, proxy: PreviewProxyState): string | undefined {
  return proxy.status === 'ready' ? proxy.previewSrc : src;
}

export function usePreviewMediaSource(src: string | undefined, enabled = true, sourceRevision?: string) {
  const source = enabled && isPreviewable(src) ? src : '';
  const sources = useMemo(() => new Map(source ? [[source, sourceRevision]] : []), [source, sourceRevision]);
  const revision = useProxySources(sources);
  const proxy = stateFor(source || undefined, sourceRevision);
  const previewSrc = resolvePreviewSrc(src, proxy);
  return {
    sourceSrc: src,
    previewSrc,
    posterSrc: mediaPosterUrl(source || undefined, sourceRevision),
    proxy,
    requestFallback: useCallback(() => {
      if (source) reportPreviewPlaybackFailure(source, undefined, sourceRevision, previewSrc !== source);
    }, [source, sourceRevision, previewSrc]),
    revision,
  };
}

export function usePreviewTimelineState(state: TimelineState) {
  const sources = useMemo(() => videoSources(state.items), [state.items]);
  const revision = useProxySources(sources);
  const previewState = useMemo<TimelineState>(() => {
    void revision; // recompute when the proxy cache bumps (proxies live in module state)
    return {
      ...state,
      items: state.items.map((item) => {
        if (item.kind !== 'video' || !item.src) return item;
        const proxy = stateFor(item.src, sources.get(item.src));
        const previewSrc = resolvePreviewSrc(item.src, proxy);
        return previewSrc && previewSrc !== item.src ? { ...item, src: previewSrc } : item;
      }),
    };
  }, [state, revision, sources]);
  const proxies = [...sources].map(([src, rev]) => ({ src, proxy: stateFor(src, rev) }));
  return {
    state: previewState,
    proxies,
    requestFallback: (src: string, proxyFailed?: boolean) => {
      reportPreviewPlaybackFailure(src, undefined, sources.get(src), proxyFailed);
    },
  };
}

/** Resolve preview proxies across the complete reachable nested-sequence graph. */
export function usePreviewProjectDoc(project: ProjectDoc, timelineId: string) {
  const voice = usePreviewVoice(project, timelineId);
  const plan = useMemo(() => resolveTimelineRenderPlan(project, timelineId), [project, timelineId]);
  const reachable = useMemo(() => new Set(plan.timelineIds), [plan.timelineIds]);
  const sources = useMemo(() => videoSources(project.timelines
    .filter((timeline) => reachable.has(timeline.id))
    .flatMap((timeline) => timeline.items)), [project.timelines, reachable]);
  const revision = useProxySources(sources);
  const previewProject = useMemo<ProjectDoc>(() => {
    void revision; // recompute when the proxy cache bumps (proxies live in module state)
    return {
      ...project,
      timelines: project.timelines.map((timeline) => ({
        ...timeline,
        items: timeline.items.map((item) => {
          if (voice && item.kind === 'audio') return previewVoiceItem(item, voice);
          if (item.kind !== 'video' || !item.src) return item;
          const proxy = stateFor(item.src, sources.get(item.src));
          const previewSrc = resolvePreviewSrc(item.src, proxy);
          return previewSrc && previewSrc !== item.src ? { ...item, src: previewSrc } : item;
        }),
      })),
    };
  }, [project, revision, voice, sources]);
  const state = previewProject.timelines.find((timeline) => timeline.id === timelineId)!;
  return {
    project: previewProject,
    state,
    plan,
    proxies: [...sources].map(([src, rev]) => ({ src, proxy: stateFor(src, rev) })),
    requestFallback: (src: string, proxyFailed?: boolean) => {
      reportPreviewPlaybackFailure(src, undefined, sources.get(src), proxyFailed);
    },
  };
}

/** Remotion appends a time fragment. The query must still match the exact source. */
export function failedPreviewSource(
  proxies: readonly { src: string; proxy: PreviewProxyState }[],
  failed: string,
  base: string,
) {
  if (!failed) return;
  const normalize = (url: string) => new URL(url, base).href.split('#', 1)[0];
  const url = normalize(failed);
  const hit = proxies.find(({ proxy }) =>
    proxy.status === 'ready' && proxy.previewSrc && normalize(proxy.previewSrc) === url);
  if (hit) return { src: hit.src, proxyFailed: true };
  const master = proxies.find(({ src }) => src && normalize(src) === url);
  if (master) return { src: master.src, proxyFailed: false };
}

type PreviewVoice = { src: string; revision?: string; url: string };

export function previewVoiceItem(item: TimelineItem, voice: PreviewVoice): TimelineItem {
  if (item.kind !== 'audio' || item.src !== voice.src || item.denoisedSrc ||
      (item.sourceRevision ?? item.sourceContentHash) !== voice.revision) return item;
  const bounds = item.agentVoiceBounds;
  return {
    ...item, src: voice.url,
    ...(bounds?.src === item.src ? { agentVoiceBounds: { ...bounds, src: voice.url } } : {}),
  };
}

/** Cache at most one local WAV. Keep object URLs out of ProjectDoc persistence and exports. */
function usePreviewVoice(project: ProjectDoc, timelineId: string) {
  const items = project.timelines.find(t => t.id === timelineId)?.items;
  const voice = useMemo(() => items?.reduce<TimelineItem | undefined>((best, item) =>
    item.kind === 'audio' && isPreviewable(item.src) && /\.wav$/i.test(item.src) && !item.denoisedSrc &&
      (!best || item.durationInFrames > best.durationInFrames) ? item : best, undefined), [items]);
  const src = voice?.src;
  const revision = voice?.sourceRevision ?? voice?.sourceContentHash;
  // Identity must change on A -> B -> A as the first URL was already revoked.
  const request = useMemo(() => ({ src, revision, timelineId }), [src, revision, timelineId]);
  const [cached, save] = useState<{ request: typeof request; voice: PreviewVoice } | null>(null);
  useEffect(() => {
    const { src, revision } = request;
    if (!src) return;
    const controller = new AbortController();
    let url: string | undefined;
    void fetch(src, { signal: controller.signal, priority: 'high' }).then(async response => {
      const size = Number(response.headers.get('content-length'));
      if (response.status !== 200 || !(size > 0 && size <= 128 * 1024 * 1024) ||
          !response.headers.get('content-type')?.startsWith('audio/')) {
        controller.abort();
        return;
      }
      const blob = await response.blob();
      if (controller.signal.aborted || blob.size !== size) return;
      url = URL.createObjectURL(blob);
      save({ request, voice: { src, revision, url } });
    }).catch(() => {}); // Fall back to the original stream on an unavailable or aborted request.
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [request]);
  return cached?.request === request ? cached.voice : null;
}
