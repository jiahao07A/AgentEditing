import type { TimelineItem, TimelineState } from '../editor/types';
import { standaloneMotionGraphicState } from '../export/nleExportPlan';
import { t } from '../i18n/locale';
import { sanitizeFileName } from './fileName';
import { downloadBlob } from '../export/exportFiles';

// Single-clip render helpers for exporting MG animation or baking it to video. Build a one-item
// sub-timeline (the clip at frame 0, on the project's canvas) and POST it to
// /render-clip. Export downloads a ProRes 4444 alpha .mov;
// bake = opaque h264 saved under uploads, returned as a path.

function clipState(state: TimelineState, item: TimelineItem): TimelineState {
  return { ...state, selectedId: null, transitions: [], markers: [], items: [{ ...item, startFrame: 0 }] };
}

async function fail(res: Response, verb: string, signal?: AbortSignal): Promise<never> {
  signal?.throwIfAborted();
  const info = (await res.json().catch(() => null)) as { error?: string } | null;
  signal?.throwIfAborted();
  throw new Error(info?.error ?? t('{verb}失败（{status}）', { verb: t(verb), status: res.status }));
}

export interface ClipMovExportOptions {
  onFrames?: (done: number, total: number) => void;
  /** Download filename or basename. A trailing .mov is normalized automatically. */
  filename?: string;
  signal?: AbortSignal;
}

export interface RenderedClipMov {
  blob: Blob;
  filename: string;
}

/** Render an MG animation to a ProRes 4444 alpha .mov without deciding where it is saved. */
export async function renderClipMovBlob(
  state: TimelineState,
  item: TimelineItem,
  options: ClipMovExportOptions = {},
): Promise<RenderedClipMov> {
  const { signal } = options;
  signal?.throwIfAborted();
  const requestedName = options.filename?.replace(/\.mov$/i, '') ?? item.name;
  const filename = sanitizeFileName(requestedName, 'clip');
  const progressId = options.onFrames && globalThis.crypto?.randomUUID?.();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const poll = async () => {
    try {
      const response = await fetch('/render-clip?progress=' + progressId, { signal: controller.signal });
      if (response.ok) {
        const { done, total } = await response.json();
        if (!controller.signal.aborted && total > 0 && done >= 0 && done <= total) options.onFrames?.(done, total);
      }
    } catch { /* Rendering remains independent of progress support and network errors. */ }
    if (!controller.signal.aborted) timer = setTimeout(poll, 800);
  };
  if (progressId) timer = setTimeout(poll, 800);
  let res: Response;
  try {
    res = await fetch('/render-clip', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        state: standaloneMotionGraphicState(state, item),
        codec: 'prores',
        transparent: true,
        mode: 'download',
        filename, progressId,
      }),
      signal,
    });
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  signal?.throwIfAborted();
  if (!res.ok) await fail(res, '导出', signal);
  signal?.throwIfAborted();
  const blob = await res.blob();
  signal?.throwIfAborted();
  return { blob, filename: `${filename}.mov` };
}

/** Export MG animation → ProRes 4444 alpha.mov, downloaded in the browser*/
export async function exportClipMov(
  state: TimelineState,
  item: TimelineItem,
  options: ClipMovExportOptions = {},
): Promise<void> {
  const rendered = await renderClipMovBlob(state, item, options);
  downloadBlob(rendered.blob, rendered.filename, options.signal);
}

/** Convert to video → opaque h264 mp4 saved under uploads; returns its path (alpha is
 * flattened — this env's ffmpeg can't encode alpha webm/vp9). */
export async function bakeClipToVideo(state: TimelineState, item: TimelineItem, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const res = await fetch('/render-clip', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ state: clipState(state, item), codec: 'h264', transparent: false, mode: 'bake' }),
    signal,
  });
  return bakedPath(res, '转换', signal);
}

/** Bake a clip to a transparent ProRes 4444 .mov under uploads; returns its path. The
 *  local renderer CAN encode ProRes alpha (unlike alpha webm), so this is the intermediate
 *  the e2b transcode reads. */
async function bakeClipToProres(state: TimelineState, item: TimelineItem, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const res = await fetch('/render-clip', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ state: clipState(state, item), codec: 'prores', transparent: true, mode: 'bake' }),
    signal,
  });
  return bakedPath(res, '转换', signal);
}

/** Render to video (transparent) → VP9 alpha WebM under uploads; returns its path. Renders a transparent
 *  ProRes .mov locally, then transcodes it to alpha webm in the e2b sandbox (whose ffmpeg
 *  can do vp9-alpha, which the local build cannot). This is the true " to video =
 *  alpha webm". Throws if the sandbox is unavailable — the caller falls back to opaque h264. */
export async function bakeClipToAlphaWebm(state: TimelineState, item: TimelineItem, signal?: AbortSignal): Promise<string> {
  const source = await bakeClipToProres(state, item, signal);
  signal?.throwIfAborted();
  const res = await fetch('/e2b/transcode-alpha', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source }),
    signal,
  });
  return bakedPath(res, '透明编码', signal);
}

async function bakedPath(res: Response, verb: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  if (!res.ok) await fail(res, verb, signal);
  const { path } = await res.json() as { path: string };
  signal?.throwIfAborted();
  if (typeof path !== 'string' || !path.trim()) throw new Error('Render returned no media path');
  return path;
}
