import { importLimits } from '../../shared/import-limits';
export { importLimits };

export interface ImportPreferences {
  scan: number;
  total: number;
  videos: number;
  storage: 'auto' | 'reference' | 'copy';
}

export function commitImportLimit(input: HTMLInputElement, previous: number): number {
  const value = input.valueAsNumber;
  const next = Number.isFinite(value)
    ? Math.max(1, Math.min(Number(input.max), Math.trunc(value)))
    : previous;
  input.value = String(next);
  return next;
}

export const importSettingsKey = 'agentediting.import.v1';
export const defaultImportSettings: ImportPreferences = { scan: 32, total: 4, videos: 2, storage: 'auto' };
export function canReferenceLocalMedia() {
  return (
    typeof window !== 'undefined' &&
    typeof window.openChatCutDesktop?.importLocalMedia === 'function' &&
    typeof window.openChatCutDesktop.getPathForFile === 'function'
  );
}

export function readImportSettings(): ImportPreferences {
  let data: Partial<ImportPreferences>;
  try {
    data = JSON.parse(localStorage.getItem(importSettingsKey) ?? '{}') ?? {};
  } catch {
    return { ...defaultImportSettings };
  }
  const valid = (n: unknown, max: number): n is number =>
    typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= max;
  const scan = valid(data.scan, importLimits.scan) ? data.scan : defaultImportSettings.scan;
  const total = valid(data.total, importLimits.total) ? data.total : defaultImportSettings.total;
  const videos = valid(data.videos, importLimits.videos) ? data.videos : defaultImportSettings.videos;
  const storage = data.storage === 'copy' || data.storage === 'reference' ? data.storage : 'auto';
  return { scan, total, videos: Math.min(total, videos), storage };
}

// A renamed File no longer carries its native desktop path. Keep the real
// file only for the lifetime of the import, never as serializable project data.
export const importSources = new WeakMap<File, { original?: File; copy?: boolean; copySourceKey?: string; strict?: boolean }>();

/** Apply the same transfer policy to media rows and explicitly chosen documents. */
export function prepareImportSource(file: File, storage: string, original = file, key?: string | symbol) {
  const desktop = canReferenceLocalMedia();
  if (storage === 'copy') {
    importSources.set(file, { copy: true, copySourceKey: desktop && typeof key === 'string' ? key : undefined });
    return;
  }
  const strict = storage === 'reference' || (storage === 'auto' && (desktop || (typeof window !== 'undefined' && !!window.openChatCutDesktop)));
  if (strict) {
    let path;
    try {
      if (desktop) path = window.openChatCutDesktop?.getPathForFile(original);
    } catch { /* The native path may be unavailable for browser-created files. */ }
    if (!path) throw Error('无法获取原片路径，请从桌面版重新选择文件');
  }
  if (desktop) importSources.set(file, { original, strict });
}
