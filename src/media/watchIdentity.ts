import { normalizeSha256Hash } from '../../shared/content-hash';
import { findCanonicalMediaAsset } from '../editor/mediaContentIdentity';
import type { MediaAsset } from '../editor/types';
import { assetSourceKey } from './importQueue';

export function currentContentHashes(assets: readonly MediaAsset[]): string[] {
  const hashes = new Set<string>();
  for (const asset of assets) {
    if (asset.importPending) continue;
    const hash = normalizeSha256Hash(asset.sourceContentHash);
    if (hash) hashes.add(hash);
  }
  return [...hashes];
}

export function identifyWatchFile(
  assets: readonly MediaAsset[], accepted: ReadonlySet<string>, hash?: string, source?: string,
) {
  if (hash && (accepted.has(hash) || findCanonicalMediaAsset(assets, hash))) return 'duplicate';
  if (!source && !hash) return 'new';
  let pending = false;
  for (const asset of assets) {
    const other = normalizeSha256Hash(asset.sourceContentHash);
    const matches = hash && other ? other === hash : source && assetSourceKey(asset) === source;
    if (!matches) continue;
    if (!asset.importPending) return 'duplicate';
    pending = true;
  }
  return pending ? 'pending' : 'new';
}

// Provisional imports must not hold up unrelated files in the editor queue.
export async function waitForManualImport(current: () => boolean, identity: () => string, deadline: number) {
  while (current() && identity() === 'pending') {
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return current();
}
