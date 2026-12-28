import { derivedMediaSuffix, possibleMediaOriginal, uploadFileStem } from '../shared/derived-media.ts';
import { UploadInUseError, uploadMutationKey, uploadNameOfSource } from './media-dir.ts';
import { cachedProjectScan } from './storage/sqlite-store.ts';

// Inspect raw values: an older editor may not be able to migrate a newer
// project, but that doesn't make its files safe to remove.
const projectUploads = cachedProjectScan(documents => {
  const names = new Set<string>();
  const derivatives = new Map<string, Set<string>>();
  for (const value of documents) {
    const pending: unknown[] = [value];
    while (pending.length) {
      const next = pending.pop();
      if (typeof next === 'string') {
        const src = uploadNameOfSource(next);
        if (!src) continue;
        const key = uploadMutationKey(src);
        if (names.has(key)) continue;
        names.add(key);
        const suffix = derivedMediaSuffix(key);
        if (!suffix) continue;
        const stem = key.slice(0, -suffix.length);
        const family = derivatives.get(stem) ?? new Set<string>();
        family.add(key);
        derivatives.set(stem, family);
      } else if (next && typeof next === 'object') {
        for (const child of Object.values(next)) pending.push(child);
      }
    }
  }
  return { names, derivatives };
});

export function assertUploadNotReferenced(name: string): void {
  const key = uploadMutationKey(name);
  const { names, derivatives } = projectUploads();
  if (names.has(key)) throw new UploadInUseError('工程、版本或草案仍在使用该素材');
  for (const derived of derivatives.get(uploadFileStem(key)) ?? []) {
    if (possibleMediaOriginal(derived, key)) throw new UploadInUseError('工程、版本或草案仍通过预览使用该原片');
  }
}
