import { createScanQueue, scanConcurrency, type PendingScan, type IndexStage, type ReportStage } from './indexSceneScan';
import { readSamplingConfig, samplingKey } from './samplingConfig';
import type { MediaAsset } from '../../editor/types';
import { sourceRevisionOf } from '../../editor/mediaSourceRevision';
import { sampleAssetFrames, SemanticMediaDecodeError } from './mediaFrames';
import { desktopNativeInferenceEnabled } from '../../transcript/desktop-inference-preference';
import type { SemanticClient } from './semanticClient';
import type { SemanticDevice, SemanticVectorRecord } from './types';
import { replaceAssetVectors } from './vectorStore';

export interface IndexProgress {
  detail?: { name: string; stage: IndexStage; done?: number; total?: number; started: number };
  completed: number;
  skipped: number;
}

export const isAbortError = (reason: unknown) =>
  reason instanceof DOMException && reason.name === 'AbortError';

export async function loadWithFallback(
  client: SemanticClient,
  preferred: SemanticDevice,
  signal: AbortSignal,
  load: (device: SemanticDevice, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  try {
    await load(preferred, signal);
  } catch (reason) {
    if ((preferred !== 'webgpu' && !desktopNativeInferenceEnabled()) || signal.aborted) throw reason;
    client.cancel();
    await load('wasm', signal);
  }
}


export function indexQueue(assets: MediaAsset[], fps = 30) {
  // Stable ordering within each cost class keeps imports predictable.
  const cost = (a: MediaAsset) => a.kind !== 'video' ? 0 : a.durationInFrames <= fps * 30 ? 1
    : a.durationInFrames <= fps * 120 ? 2 : 3;
  return assets.toSorted((a, b) => cost(a) - cost(b));
}

function prepare(asset: MediaAsset, signal: AbortSignal, config: ReturnType<typeof readSamplingConfig>, pending?: PendingScan) {
  const started = Date.now();
  let listener: ReportStage | undefined;
  let detail: NonNullable<IndexProgress['detail']> = { name: asset.name, stage: 'opening', started };
  let key = samplingKey(config);
  const frames = sampleAssetFrames(asset, signal, config, (stage, done, total) => {
    detail = { name: asset.name, stage, done, total, started };
    listener?.(stage, done, total);
  }, pending, reason => { key += ':uniform:' + reason; }).then(value => ({ value }), error => ({ error }));
  return { frames, config, started, get key() { return key; }, sourceRevision: sourceRevisionOf(asset), listen(report: ReportStage) {
    listener = report;
    report(detail.stage, detail.done, detail.total);
  } };
}

export async function indexSemanticAssets(
  scopeId: string,
  client: SemanticClient,
  assets: MediaAsset[],
  signal: AbortSignal,
  onProgress: (progress: IndexProgress) => void,
  fps = 30,
  config = readSamplingConfig(),
  staging = false,
): Promise<IndexProgress> {
  const queue = indexQueue(assets, fps);
  const stop = new AbortController();
  const active = AbortSignal.any([signal, stop.signal]);
  const lanes = scanConcurrency(globalThis.navigator?.hardwareConcurrency ?? 1, config.scanLanes, client.usesBrowserCpu);
  const scan = config.enhanced && lanes > 1 ? createScanQueue(queue, active, lanes, fps) : undefined;
  let completed = 0, skipped = 0;
  let next: ReturnType<typeof prepare> | undefined;
  try {
    for (const [i, asset] of queue.entries()) {
      active.throwIfAborted();
      const task = next ?? prepare(asset, active, config, scan?.(i));
      next = undefined;
      const report: ReportStage = (stage, done, total) => onProgress({
        completed, skipped, detail: { name: asset.name, stage, done, total, started: task.started },
      });
      task.listen(report);
      const frames = await task.frames;
      active.throwIfAborted();
      if ('error' in frames) {
        if (!(frames.error instanceof SemanticMediaDecodeError)) throw frames.error;
        skipped++;
        console.warn('[semantic-index] decode skipped', i + 1);
        onProgress({ completed, skipped });
        continue;
      }
      // Overlap one short decode with inference. Never queue a second large frame set.
      const following = queue[i + 1];
      if (following && following.durationInFrames <= fps * 30 && frames.value.length <= 12
        && Math.max(task.config.maxSceneFrames, task.config.maxFallbackFrames) <= 96) {
        next = prepare(following, active, config, scan?.(i + 1));
      }
      const sourceRevision = task.sourceRevision;
      const records: SemanticVectorRecord[] = [];
      for (const [j, frame] of frames.value.entries()) {
        active.throwIfAborted();
        report('embedding', j + 1, frames.value.length);
        const cancel = () => client.cancel();
        let timedOut = false;
        const timer = setTimeout(() => { if (!active.aborted) { timedOut = true; cancel(); } }, 90_000);
        try {
          const vector = await client.embedImage(frame, active);
          records.push({
            scopeId, assetId: asset.id, samplingKey: task.key, sourceRevision,
            sampleTime: frame.sampleTime, sceneId: frame.sceneId, sceneStart: frame.sceneStart,
            sceneEnd: frame.sceneEnd, vector,
          });
        } catch (error) {
          if (timedOut) throw new Error('Semantic inference timed out');
          throw error;
        } finally {
          clearTimeout(timer);
        }
      }
      active.throwIfAborted();
      report('saving');
      await replaceAssetVectors(scopeId, asset.id, records, staging);
      completed++;
      onProgress({ completed, skipped });
      const ms = Date.now() - task.started;
      if (i === 0 || ms > 10000 || completed % 50 === 0) {
        console.info('[semantic-index]', { completed, skipped, total: queue.length, frames: records.length, ms });
      }
    }
    return { completed, skipped };
  } finally {
    stop.abort();
  }
}

export function indexHealth(records: readonly SemanticVectorRecord[]) {
  const failed = new Set<string>(), fallback = new Set<string>(), unsynced = new Set<string>();
  for (const record of records) {
    if (record.samplingKey?.includes(':uniform:')) fallback.add(record.assetId);
    if (record.samplingKey?.endsWith(':uniform:failed')) failed.add(record.assetId);
    if (record.pendingSync) unsynced.add(record.assetId);
  }
  return { fallbackCount: fallback.size, retryCount: failed.size, syncCount: unsynced.size };
}

export function pendingIndexAssets(assets: MediaAsset[], records: SemanticVectorRecord[], rebuild: boolean, migrate = false) {
  const indexed = new Set(records.filter(r => (!migrate || r.generation) && !r.pendingSync && !r.samplingKey?.endsWith(':uniform:failed'))
    .map(r => r.assetId));
  return assets.filter(asset => rebuild || !indexed.has(asset.id));
}

// Retrying a local-only generation should upload its original samples, even
// if the user has since changed sampling presets. Do not decode them again.
export async function syncCachedAssets(scope: string, assets: MediaAsset[], records: SemanticVectorRecord[],
  signal: AbortSignal, staging = false) {
  const byId = new Map<string, SemanticVectorRecord[]>();
  for (const row of records) {
    if ((!row.pendingSync && row.generation) || row.scopeId !== scope || row.samplingKey?.endsWith(':uniform:failed')) continue;
    const group = byId.get(row.assetId) ?? [];
    group.push(row);
    byId.set(row.assetId, group);
  }
  const remaining: MediaAsset[] = [];
  for (const asset of assets) {
    signal.throwIfAborted();
    const group = byId.get(asset.id);
    if (group && group.every(row => row.sourceRevision === sourceRevisionOf(asset))) {
      await replaceAssetVectors(scope, asset.id, group, staging);
    } else remaining.push(asset);
  }
  return remaining;
}
