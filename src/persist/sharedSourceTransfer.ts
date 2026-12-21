import type { ProjectDoc } from '../editor/types';
import { identifySource } from '../media/shared/client';

// A portable proxy may have different bytes from its original master. Pin the
// actual carried representation and keep the master identity intact.
export async function pinPortableSources(
  doc: ProjectDoc,
  restricted: Map<string, string>,
  identify = identifySource,
) {
  for (const asset of doc.assets) {
    const pin = asset.sharedSource;
    if (!pin || restricted.has(asset.src)) continue;
    // An offline master can still have a previously verified cached copy.
    // Never re-bind its license to replacement bytes just because paths match.
    const current = await identify(asset.src).catch(() => null);
    const transferHash = current?.stamp === pin.stamp ? current.hash : pin.transferHash;
    asset.sharedSource = { ...pin, transferHash };
  }
}

export async function bindCarriedSources(
  doc: ProjectDoc,
  entries: readonly {src: string; sha256: string}[],
  identify = identifySource,
) {
  const carried = new Map(entries.map((e) => [e.src, e.sha256]));
  for (const asset of doc.assets) {
    const pin = asset.sharedSource;
    const expected = carried.get(asset.src);
    if (!pin || !expected) continue;
    const current = await identify(asset.src);
    if (current.hash !== expected || (pin.transferHash && pin.transferHash !== expected))
      throw Error('携带素材内容不一致，无法更新原片标识 ' + asset.name);
    asset.sharedSource = { ...pin, stamp: current.stamp, transferHash: current.hash };
  }
}
