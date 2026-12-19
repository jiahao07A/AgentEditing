// Sampling configuration for local semantic indexing.
//
// Frame sampling for BOTH web and desktop runs happens in the renderer
// (mediaFrames.ts; the desktop native worker only encodes the sampled
// frames), so tuning these values here covers every runtime.
//
// Persisted in localStorage so tuning survives reloads; defaults mirror the
// original hard-coded constants in mediaFrames.ts. Invalid or missing values
// always fall back to the defaults — bad storage must never break indexing.

export interface SemanticSamplingConfig {
  readonly enhanced: boolean;
  readonly scanLanes: number;
  readonly minimumScore: number;
  /** Fallback interval between samples when scene detection is unavailable (seconds). */
  readonly intervalSeconds: number;
  /** Hard cap on fallback-mode sample count (per asset). */
  readonly maxFallbackFrames: number;
  /** Hard cap on scene-aware sample count (per asset). */
  readonly maxSceneFrames: number;
  /** How many semantic matches a search returns at most. */
  readonly resultLimit: number;
  /** Relative floor: results scoring below <best> * floor are discarded (0..1). */
  readonly relativeFloor: number;
  /** Similarity at/above which two assets are reported as suspected duplicates (0..1). */
  readonly duplicateThreshold: number;
  /** Videos at/above this duration (seconds) attempt scene-aware indexing. */
  readonly longVideoSeconds: number;
}

// Opt-in only. See semantic-baseline.md for the short-clip calibration set.
export const SHORT_CLIP_FLOOR = 0.39;

export const DEFAULT_SAMPLING_CONFIG: SemanticSamplingConfig = {
  scanLanes: 0, enhanced: true, minimumScore: 0,
  intervalSeconds: 15,
  maxFallbackFrames: 12,
  maxSceneFrames: 96,
  resultLimit: 24,
  relativeFloor: 0.85,
  duplicateThreshold: 0.985,
  longVideoSeconds: 60,
};

export const SAMPLING_CONFIG_KEY = 'cc.semanticSamplingConfig';

export const samplingPresets = {
  quick: { enhanced: true, intervalSeconds: 15, maxFallbackFrames: 12, maxSceneFrames: 96 },
  balanced: { enhanced: true, intervalSeconds: 3, maxFallbackFrames: 96, maxSceneFrames: 96 },
  fine: { enhanced: true, intervalSeconds: 1, maxFallbackFrames: 240, maxSceneFrames: 240 },
};

export function uniformFrameCount(seconds: number, config: SemanticSamplingConfig) {
  if (!Number.isFinite(seconds) || seconds <= 0.25) return 1;
  const intervals = Math.ceil(seconds / config.intervalSeconds);
  return Math.min(config.maxFallbackFrames, config.enhanced
    ? Math.max(seconds >= 1 ? 3 : 1, intervals + 1) : intervals);
}

const INTERVAL_MIN = 1;
const INTERVAL_MAX = 300;
const FRAMES_MIN = 1;
const FRAMES_MAX = 480;
const RESULT_LIMIT_MIN = 1;
const RESULT_LIMIT_MAX = 100;
const RATIO_MIN = 0;
const RATIO_MAX = 1;
const DUPLICATE_THRESHOLD_MAX = 0.999;
const LONG_VIDEO_MIN = 10;
const LONG_VIDEO_MAX = 600;

function finiteInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' ? Math.round(value) : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function finiteRatio(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(RATIO_MAX, Math.max(RATIO_MIN, parsed));
}

function finiteDuplicateThreshold(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(DUPLICATE_THRESHOLD_MAX, Math.max(RATIO_MIN, parsed));
}

export function normalizeSamplingConfig(value: unknown): SemanticSamplingConfig {
  const record = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  return {
    scanLanes: finiteInt(record.scanLanes, 0, 0, 3),
    enhanced: record.enhanced !== false,
    minimumScore: finiteRatio(record.minimumScore, 0),
    intervalSeconds: finiteInt(
      record.intervalSeconds, DEFAULT_SAMPLING_CONFIG.intervalSeconds, INTERVAL_MIN, INTERVAL_MAX,
    ),
    maxFallbackFrames: finiteInt(
      record.maxFallbackFrames, DEFAULT_SAMPLING_CONFIG.maxFallbackFrames, FRAMES_MIN, FRAMES_MAX,
    ),
    maxSceneFrames: finiteInt(
      record.maxSceneFrames, DEFAULT_SAMPLING_CONFIG.maxSceneFrames, FRAMES_MIN, FRAMES_MAX,
    ),
    resultLimit: finiteInt(
      record.resultLimit, DEFAULT_SAMPLING_CONFIG.resultLimit, RESULT_LIMIT_MIN, RESULT_LIMIT_MAX,
    ),
    relativeFloor: finiteRatio(record.relativeFloor, DEFAULT_SAMPLING_CONFIG.relativeFloor),
    duplicateThreshold: finiteDuplicateThreshold(record.duplicateThreshold, DEFAULT_SAMPLING_CONFIG.duplicateThreshold),
    longVideoSeconds: finiteInt(
      record.longVideoSeconds, DEFAULT_SAMPLING_CONFIG.longVideoSeconds, LONG_VIDEO_MIN, LONG_VIDEO_MAX,
    ),
  };
}

export function readSamplingConfig(large = false): SemanticSamplingConfig {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_SAMPLING_CONFIG;
    const raw = localStorage.getItem(SAMPLING_CONFIG_KEY);
    if (!raw) return DEFAULT_SAMPLING_CONFIG;
    const saved = JSON.parse(raw);
    const config = normalizeSamplingConfig(saved);
    return large ? { ...config, minimumScore: finiteRatio(saved?.largeMinimumScore, 0) } : config;
  } catch {
    return DEFAULT_SAMPLING_CONFIG;
  }
}

export function writeSamplingConfig(config: SemanticSamplingConfig, large = false): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const current = readSamplingConfig(!large);
    const next = normalizeSamplingConfig(config);
    localStorage.setItem(SAMPLING_CONFIG_KEY, JSON.stringify({
      ...next, minimumScore: large ? current.minimumScore : next.minimumScore,
      largeMinimumScore: large ? next.minimumScore : current.minimumScore,
    }));
  } catch {
    // Best-effort: in-memory defaults stay active for this session.
  }
}

// Undefined means legacy data only. Null means conflicting explicit policies.
export function slotPolicy(records: readonly { samplingKey?: string }[]): string | null | undefined {
  let policy: string | undefined;
  for (const row of records) {
    const key = row.samplingKey?.split(':uniform:')[0];
    if (!key) continue;
    if (policy && policy !== key) return null;
    policy = key;
  }
  return policy;
}

export function samplingKey(c = readSamplingConfig()) {
  return [c.enhanced ? 'dense1' : 'fast', c.intervalSeconds, c.maxFallbackFrames,
    c.maxSceneFrames, c.longVideoSeconds].join(':');
}

// Supplementing a slot preserves its sampling policy. Search controls and
// concurrency still come from current preferences. Only a rebuild changes density.
export function slotSamplingConfig(key?: string, current = readSamplingConfig()) {
  const policy = key?.split(':uniform:')[0];
  if (!policy) return current;
  const [mode, intervalSeconds, maxFallbackFrames, maxSceneFrames, longVideoSeconds] = policy.split(':');
  const config = normalizeSamplingConfig({
    ...current, enhanced: mode === 'dense1', intervalSeconds, maxFallbackFrames, maxSceneFrames, longVideoSeconds,
  });
  return samplingKey(config) === policy ? config : current;
}
