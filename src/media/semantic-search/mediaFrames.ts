import { scanForIndex, type PendingScan, type ReportStage } from './indexSceneScan';
import type { MediaAsset } from '../../editor/types';
import type { FramePixels } from './types';
import {
  readSamplingConfig,
  type SemanticSamplingConfig,
} from './samplingConfig';

const MAX_FRAME_EDGE = 448;
const SHORT_SCENE_SECONDS = 4;
const MAX_DETECTED_SCENES = 500;
const SAME_SEEK_THRESHOLD_SECONDS = 0.01;
const MIN_VIDEO_DURATION_SECONDS = 0.25;
const VIDEO_END_EPSILON_SECONDS = 0.01;

export class SemanticMediaDecodeError extends Error {
  constructor() {
    super('Unable to decode media for semantic indexing');
    this.name = 'SemanticMediaDecodeError';
  }
}

const throwIfAborted = (signal: AbortSignal) => {
  if (signal.aborted) throw new DOMException('Indexing canceled', 'AbortError');
};

function waitForMedia(target: HTMLImageElement | HTMLVideoElement, eventName: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => onError(), 20_000);
    const cleanup = () => {
      clearTimeout(timer);
      target.removeEventListener(eventName, onReady);
      target.removeEventListener('error', onError);
      signal.removeEventListener('abort', onAbort);
    };
    const onReady = () => { cleanup(); resolve(); };
    const onError = () => { cleanup(); reject(new SemanticMediaDecodeError()); };
    const onAbort = () => { cleanup(); reject(new DOMException('Indexing canceled', 'AbortError')); };
    target.addEventListener(eventName, onReady, { once: true });
    target.addEventListener('error', onError, { once: true });
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function capturePixels(
  source: CanvasImageSource,
  width: number,
  height: number,
  sample: Pick<FramePixels, 'sampleTime' | 'sceneId' | 'sceneStart' | 'sceneEnd'>,
): FramePixels {
  const scale = Math.min(1, MAX_FRAME_EDGE / Math.max(width, height));
  const targetWidth = Math.max(1, Math.round(width * scale));
  const targetHeight = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('Canvas is unavailable');
  context.drawImage(source, 0, 0, targetWidth, targetHeight);
  const pixels = context.getImageData(0, 0, targetWidth, targetHeight);
  return { data: pixels.data, width: targetWidth, height: targetHeight, ...sample };
}

async function sampleImage(asset: MediaAsset, signal: AbortSignal): Promise<FramePixels[]> {
  const image = new Image();
  image.crossOrigin = 'anonymous';
  image.src = asset.src;
  if (!image.complete) await waitForMedia(image, 'load', signal);
  throwIfAborted(signal);
  return [capturePixels(image, image.naturalWidth, image.naturalHeight, { sampleTime: 0 })];
}

async function seekVideo(video: HTMLVideoElement, time: number, signal: AbortSignal): Promise<void> {
  if (Math.abs(video.currentTime - time) < SAME_SEEK_THRESHOLD_SECONDS) return;
  video.currentTime = time;
  await waitForMedia(video, 'seeked', signal);
}

function fallbackSamplePlan(
  duration: number,
  config: SemanticSamplingConfig = readSamplingConfig(),
): SceneSamplePlan[] {
  if (!Number.isFinite(duration) || duration <= MIN_VIDEO_DURATION_SECONDS) {
    return [{ sampleTime: 0 }];
  }
  const count = Math.min(
    config.maxFallbackFrames,
    Math.max(1, Math.ceil(duration / config.intervalSeconds)),
  );
  const step = duration / count;
  return Array.from({ length: count }, (_, index) => {
    return {
      sampleTime: Number(Math.min(
        duration - VIDEO_END_EPSILON_SECONDS,
        step * (index + 0.5),
      ).toFixed(3)),
    };
  });
}

export interface SceneSamplePlan {
  sceneId?: string;
  sceneStart?: number;
  sceneEnd?: number;
  sampleTime: number;
}

function evenlySelect<T>(values: readonly T[], count: number): T[] {
  if (count >= values.length) return [...values];
  return Array.from({ length: count }, (_, index) => values[Math.floor(index * values.length / count)]!);
}

/**
 * One representative midpoint per detected shot. When the hard budget is exceeded,
 * short shots win first and remaining slots are spread across the whole source.
 */
export function sceneAwareSamplePlan(
  duration: number,
  boundaries: readonly number[],
  maxSamples: number = readSamplingConfig().maxSceneFrames,
): SceneSamplePlan[] {
  if (!Number.isFinite(duration) || duration <= MIN_VIDEO_DURATION_SECONDS) {
    return [{ sceneId: 'scene-0-0', sceneStart: 0, sceneEnd: Math.max(0, duration), sampleTime: 0 }];
  }
  const cap = Math.max(1, Math.round(maxSamples));
  const cuts = [...new Set(boundaries
    .filter((time) => Number.isFinite(time) && time > 0 && time < duration)
    .map((time) => Number(time.toFixed(3))))]
    .sort((left, right) => left - right);
  const edges = [0, ...cuts, duration];
  const shots = edges.slice(0, -1).map((sceneStart, index) => {
    const sceneEnd = edges[index + 1]!;
    return {
      sceneId: `scene-${Math.round(sceneStart * 1000)}-${Math.round(sceneEnd * 1000)}`,
      sceneStart,
      sceneEnd,
      sampleTime: Number(Math.min(
        duration - VIDEO_END_EPSILON_SECONDS,
        sceneStart + (sceneEnd - sceneStart) / 2,
      ).toFixed(3)),
    };
  });
  if (shots.length <= cap) return shots;

  const selected = new Set<SceneSamplePlan>();
  const shortShots = shots
    .filter((shot) => shot.sceneEnd - shot.sceneStart <= SHORT_SCENE_SECONDS)
    .sort((left, right) => (
      (left.sceneEnd - left.sceneStart) - (right.sceneEnd - right.sceneStart)
      || left.sceneStart - right.sceneStart
    ));
  for (const shot of shortShots.slice(0, cap)) selected.add(shot);
  const remaining = shots.filter((shot) => !selected.has(shot));
  for (const shot of evenlySelect(remaining, cap - selected.size)) selected.add(shot);
  return [...selected].sort((left, right) => left.sampleTime - right.sampleTime);
}

export async function detectSceneBoundaries(
  asset: MediaAsset,
  signal: AbortSignal,
  minSceneMs = 250,
): Promise<number[] | null> {
  if (!asset.src.startsWith('/media/uploads/')) return null;
  try {
    const response = await fetch('/api/detect-scenes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ src: asset.src, minSceneMs, maxScenes: MAX_DETECTED_SCENES }),
      signal,
    });
    if (!response.ok) return null;
    const result = await response.json() as { scenes?: Array<{ timeMs?: number }> };
    return (result.scenes ?? [])
      .map((scene) => Number(scene.timeMs) / 1000)
      .filter(Number.isFinite);
  } catch (error) {
    if (signal.aborted) throw error;
    return null;
  }
}

export function enhancedPlan(duration: number, cuts: number[] | null, config = readSamplingConfig()): SceneSamplePlan[] {
  if (!Number.isFinite(duration) || duration <= MIN_VIDEO_DURATION_SECONDS) return [{ sampleTime: 0 }];
  const cap = cuts ? config.maxSceneFrames : config.maxFallbackFrames;
  const shots = cuts ? sceneAwareSamplePlan(duration, cuts, Number.MAX_SAFE_INTEGER)
    : [{ sampleTime: duration / 2, sceneStart: 0, sceneEnd: duration }];
  if (shots.length > cap) {
    if (cap < 3) return cap === 1 ? [shots[0]!] : [shots[0]!, shots.at(-1)!];
    const inner = shots.slice(1, -1).sort((a,b) =>
      (a.sceneEnd! - a.sceneStart!) - (b.sceneEnd! - b.sceneStart!));
    const flash = inner.filter(s => s.sceneEnd! - s.sceneStart! <= 1);
    const selected = new Set(evenlySelect(flash, cap - 2));
    const other = shots.slice(1, -1).filter(s => !selected.has(s));
    return [shots[0]!, ...selected, ...evenlySelect(other, cap - 2 - selected.size), shots.at(-1)!]
      .sort((a, b) => a.sampleTime - b.sampleTime);
  }
  const counts = shots.map(() => 1);
  for (let slot = shots.length; slot < cap; slot++) {
    let best = -1, gap = 0;
    shots.forEach((shot, i) => {
      const length = shot.sceneEnd! - shot.sceneStart!;
      const target = Math.max(length >= 1 ? 3 : 1, Math.ceil(length / config.intervalSeconds) + 1);
      if (counts[i]! < target && length / counts[i]! > gap) {
        best = i;
        gap = length / counts[i]!;
      }
    });
    if (best < 0) break;
    counts[best] = counts[best]! + 1;
  }
  return shots.flatMap((shot, i) => {
    const n = counts[i]!;
    const start = shot.sceneStart!, length = shot.sceneEnd! - start;
    const margin = Math.min(0.15, length / 10);
    return Array.from({ length: n }, (_, j) => {
      const sampleTime = n === 1 ? shot.sampleTime : start + margin + j * (length - 2 * margin) / (n - 1);
      return cuts ? { ...shot, sampleTime } : { sampleTime };
    });
  });
}

export function nearlyStatic(a: FramePixels, b: FramePixels) {
  if (a.sceneId !== b.sceneId || a.data.length !== b.data.length) return false;
  let delta = 0, count = 0, changed = 0;
  for (let i = 0; i < a.data.length; i += 4 * 17) {
    for (let k = i; k < i + 3; k++) {
      const difference = Math.abs(a.data[k]! - b.data[k]!);
      if (difference > 40 && ++changed >= 6) return false;
      delta += difference;
      count++;
    }
  }
  return delta < count * 1.5;
}

// Optional observation for offline frame-time verification. The production path
// neither creates VideoFrames nor changes the requested positions.
type FrameObserver = (video: HTMLVideoElement, frame: FramePixels, retained: boolean) => void;

async function sampleVideo(asset: MediaAsset, signal: AbortSignal, config: SemanticSamplingConfig, report: ReportStage, pending?: PendingScan, fallback?: (reason: string) => void, observe?: FrameObserver): Promise<FramePixels[]> {
  const video = document.createElement('video');
  video.crossOrigin = 'anonymous';
  video.preload = 'auto';
  video.muted = true;
  video.src = asset.src;
  try {
    await waitForMedia(video, 'loadeddata', signal);
    const needsScan = config.enhanced || video.duration >= config.longVideoSeconds;
    const cuts = pending ? await pending(report) : needsScan
      ? await scanForIndex(asset.src, video.duration, config.enhanced ? 100 : 250, signal, report)
      : null;
    if (needsScan && cuts === null) fallback?.(asset.src.startsWith('/media/uploads/') ? 'failed' : 'unsupported');
    const plan = config.enhanced ? enhancedPlan(video.duration, cuts, config)
      : cuts ? sceneAwareSamplePlan(video.duration, cuts, config.maxSceneFrames)
        : fallbackSamplePlan(video.duration, config);
    const frames: FramePixels[] = [];
    for (const [index, sample] of plan.entries()) {
      report('sampling', index + 1, plan.length);
      throwIfAborted(signal);
      await seekVideo(video, sample.sampleTime, signal);
      const frame = capturePixels(video, video.videoWidth, video.videoHeight, sample);
      const keep = !config.enhanced || !frames.length || !nearlyStatic(frames.at(-1)!, frame);
      observe?.(video, frame, keep);
      if (keep) frames.push(frame);
    }
    return frames;
  } finally {
    video.removeAttribute('src');
    video.load();
  }
}

export const isSemanticMedia = (asset: MediaAsset) =>
  asset.kind === 'video' || asset.kind === 'image' || asset.kind === 'gif' || asset.kind === 'svg';

export async function sampleAssetFrames(asset: MediaAsset, signal: AbortSignal, config = readSamplingConfig(), report: ReportStage = () => {}, pending?: PendingScan, fallback?: (reason: string) => void, observe?: FrameObserver): Promise<FramePixels[]> {
  throwIfAborted(signal);
  return asset.kind === 'video' ? sampleVideo(asset, signal, config, report, pending, fallback, observe) : sampleImage(asset, signal);
}
