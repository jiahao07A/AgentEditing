import type { MediaAssetRelinkPatch } from './mediaTypes';
import { revisionAfterRelink, sourceRevisionOf, type MediaSourceDescriptor } from './mediaSourceRevision';
import { normalizeSha256Hash } from '../../shared/content-hash.js';

type RelinkSource = MediaSourceDescriptor & Pick<MediaAssetRelinkPatch, 'sourceFilename' | 'originalFilePath'>;

/** Mirror the upload route's single decoded filename. Remote URLs keep their full identity. */
export function mediaAddressKey(src: string): string {
  // Legacy records and placeholders can precede the first successful upload.
  if (typeof src !== 'string' || !src) return '';
  const pathname = src.split(/[?#]/, 1)[0]!;
  let decoded: string;
  try { decoded = decodeURIComponent(pathname); } catch { return src; }
  const prefix = '/media/uploads/';
  if (!decoded.startsWith(prefix)) return src;
  const name = decoded.slice(prefix.length);
  if (!name || name.startsWith('.') || name.includes('\\') || name.includes('/')) return src;
  if ([...name].some(char => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)) return src;
  // The project can travel between volumes with different case rules.
  return prefix + name.replace(/[. ]+$/u, '').toUpperCase();
}

function knownMasterHash(previous: Pick<RelinkSource, 'sourceContentHash' | 'sourceRevision'>) {
  return normalizeSha256Hash(previous.sourceContentHash)
    ?? (previous.sourceRevision?.startsWith('source-sha256-')
      ? normalizeSha256Hash(previous.sourceRevision.slice('source-sha256-'.length)) : undefined);
}

/** A path alone cannot prove that an existing restriction no longer applies. */
export function unverifiedSameAddress(previous: RelinkSource, patch: MediaAssetRelinkPatch): boolean {
  const oldAddress = mediaAddressKey(previous.src);
  return (!oldAddress || oldAddress === mediaAddressKey(patch.src))
    && (!knownMasterHash(previous) || !normalizeSha256Hash(patch.sourceContentHash));
}

/** Carry an existing license across a relink only when the source bytes match. */
export function sameRelinkSourceBytes(
  previous: Pick<RelinkSource, 'sourceContentHash' | 'sourceRevision'>,
  replacement: Pick<MediaAssetRelinkPatch, 'sourceContentHash'>,
): boolean {
  const oldHash = knownMasterHash(previous);
  return oldHash !== undefined && oldHash === normalizeSha256Hash(replacement.sourceContentHash);
}

/** A relink selects a replacement master. Preserve omitted source metadata
 * only for a proven same-source update or a pending upload promotion. */
export function relinkIdentity(previous: RelinkSource, patch: MediaAssetRelinkPatch, importProgress = false) {
  const oldHash = normalizeSha256Hash(previous.sourceContentHash);
  const newHash = normalizeSha256Hash(patch.sourceContentHash);
  const sameSource = oldHash && newHash
    ? oldHash === newHash
    : Boolean(patch.sourceRevision && patch.sourceRevision === sourceRevisionOf(previous));
  const preserve = sameSource || (importProgress
    && (!oldHash || !newHash || oldHash === newHash));
  return {
    sourceContentHash: newHash ?? (preserve ? oldHash : undefined),
    sourceSize: patch.sourceSize ?? (preserve ? previous.sourceSize : undefined),
    sourceModifiedAt: patch.sourceModifiedAt ?? (preserve ? previous.sourceModifiedAt : undefined),
    sourceFilename: patch.sourceFilename ?? (preserve ? previous.sourceFilename : undefined),
    originalFilePath: patch.originalFilePath ?? (preserve ? previous.originalFilePath : undefined),
    sourceRevision: sameSource ? sourceRevisionOf(previous) : patch.sourceRevision,
  };
}

export function relinkedSourceRevision(
  previous: RelinkSource,
  replacement: RelinkSource,
): string {
  const candidate = sourceRevisionOf(replacement);
  if ((replacement.sourceContentHash || replacement.sourceRevision) && candidate === sourceRevisionOf(previous)) {
    return candidate;
  }
  return revisionAfterRelink(previous, replacement);
}
