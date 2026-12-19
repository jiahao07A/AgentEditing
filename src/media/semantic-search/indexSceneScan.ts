import pLimit from 'p-limit';
import type { MediaAsset } from '../../editor/types';

export type IndexStage = 'opening' | 'scanning' | 'sampling' | 'embedding' | 'saving' | 'refreshing';
export type ReportStage = (stage: IndexStage, done?: number, total?: number) => void;

export async function scanForIndex(src: string, _duration: number, minSceneMs: number,
  signal: AbortSignal, report: ReportStage): Promise<number[] | null> {
  if (!src.startsWith('/media/uploads/')) return null;
  signal.throwIfAborted();
  const deadline = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const renew = () => {
    clearTimeout(timer);
    timer = setTimeout(() => deadline.abort(), 60_000);
  };
  try {
    report('scanning', 0, 100);
    renew();
    const response = await fetch('/api/detect-scenes/index-stream', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ src, minSceneMs }),
      signal: AbortSignal.any([signal, deadline.signal]),
    });
    if (!response.ok || !response.body) return null;
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '', percent = 0;
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) return null;
      renew();
      const lines = (buffer + value).split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        signal.throwIfAborted();
        const update = JSON.parse(line);
        if (update.failed) return null;
        if (Array.isArray(update.cuts)) return update.cuts.filter((n: number) => Number.isFinite(n) && n > 0);
        const next = Math.round(update.progress * 100);
        if (next > percent) {
          percent = next;
          report('scanning', percent, 100);
        }
      }
    }
  } catch {
    signal.throwIfAborted();
    return null;
  } finally {
    clearTimeout(timer);
    deadline.abort();
  }
}

export type PendingScan = (report: ReportStage) => Promise<number[] | null>;

export function scanConcurrency(cores: number, configured = 0, browserCpu = false) {
  const automatic = browserCpu ? 1 : cores >= 16 ? 3 : cores >= 8 ? 2 : 1;
  return [1, 2, 3].includes(configured) ? configured : automatic;
}

// Only prefetch scene boundaries, never decoded frames. Bound both the number
// of live FFmpeg processes and completed jobs waiting behind a slow source.
export function createScanQueue(assets: MediaAsset[], signal: AbortSignal, lanes: number,
  fps: number, scan = scanForIndex) {
  const limit = pLimit(lanes);
  const pending = new Map<number, PendingScan>();
  let cursor = 0;
  return (index: number): PendingScan | undefined => {
    const end = Math.min(assets.length, index + lanes * 2);
    while (!signal.aborted && cursor < end) {
      const position = cursor++;
      const asset = assets[position]!;
      if (asset.kind !== 'video' || !asset.src.startsWith('/media/uploads/')) continue;
      let latest = 0;
      let listener: ReportStage | undefined;
      const result = limit(async () => {
        if (signal.aborted) return null;
        return scan(asset.src, asset.durationInFrames / fps, 100, signal, (_, done) => {
          latest = done ?? 0;
          listener?.('scanning', latest, 100);
        });
      }).catch(() => null);
      pending.set(position, async report => {
        listener = report;
        report('scanning', latest, 100);
        const cuts = await result;
        signal.throwIfAborted();
        return cuts;
      });
    }
    const read = pending.get(index);
    pending.delete(index);
    return read;
  };
}
