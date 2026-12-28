import type { MediaAsset, ProjectDoc } from '../editor/types';
import { identifySource } from '../media/shared/client';
import { normalizeSha256Hash } from '../../shared/content-hash';

// A portable proxy may have different bytes from its original master. Pin the
// actual carried representation and keep the master identity intact.
export function pinPortableSources(
  doc: ProjectDoc,
  restricted: Map<string, string>,
  identify = identifySource,
) {
  return pinPortableAssets(doc.assets, restricted, identify);
}

export async function pinPortableAssets(
  assets: readonly MediaAsset[],
  restricted: Map<string, string>,
  identify = identifySource,
) {
  for (const asset of assets) {
    const pin = asset.sharedSource;
    if (!pin || restricted.has(asset.src)) continue;
    // An offline master can still have a previously verified cached copy.
    // Never re-bind its license to replacement bytes just because paths match.
    const current = await identify(asset.src).catch(() => null);
    const knownMasterHash = normalizeSha256Hash(asset.sourceContentHash);
    const transferHash = pin.transferHash ?? (current && (current.stamp === pin.stamp
      || (knownMasterHash !== undefined && normalizeSha256Hash(current.hash) === knownMasterHash))
      ? current.hash : undefined);
    asset.sharedSource = { ...pin, transferHash };
  }
}

export function bindCarriedSources(
  doc: ProjectDoc,
  entries: readonly {src: string; sha256: string}[],
  identify = identifySource,
) {
  return bindCarriedAssets(doc.assets, entries, identify);
}

export async function bindCarriedAssets(
  assets: readonly MediaAsset[],
  entries: readonly {src: string; sha256: string}[],
  identify = identifySource,
) {
  const carried = new Map(entries.map((e) => [e.src, e.sha256]));
  const verified = new Map<string, Awaited<ReturnType<typeof identifySource>>>();
  for (const asset of assets) {
    const pin = asset.sharedSource;
    const expected = carried.get(asset.src);
    if (!pin || !expected) continue;
    const current = verified.get(asset.src) ?? await identify(asset.src);
    verified.set(asset.src, current);
    if (current.hash !== expected || (pin.transferHash && pin.transferHash !== expected))
      throw Error('携带素材内容不一致，无法更新原片标识 ' + asset.name);
    asset.sharedSource = { ...pin, stamp: current.stamp, transferHash: current.hash };
  }
}
