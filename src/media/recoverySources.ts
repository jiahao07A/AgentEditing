import { sourceRevisionOf, type MediaSourceDescriptor } from '../editor/mediaSourceRevision';
import type { MediaAsset, TimelineState } from '../editor/types';

// Empty means legacy metadata. Null means that the same path has conflicting owners.
export type RecoveryRevision = string | null;
export function matchesRecoveryRevision(expected: RecoveryRevision | undefined, cached?: string) {
  return expected != null && expected === (cached ?? '');
}

export function mediaSources(doc: { assets: MediaAsset[]; timelines: Pick<TimelineState, 'items'>[] }) {
  const sources = new Map<string, RecoveryRevision>();
  function add({ src, sourceRevision, sourceContentHash }: Partial<MediaSourceDescriptor>) {
    if (!src) return;
    const revision = sourceRevision || sourceContentHash
      ? sourceRevisionOf({ src, sourceRevision, sourceContentHash }) : '';
    const prev = sources.get(src);
    if (prev === undefined || prev === '') sources.set(src, revision);
    else if (revision && prev !== revision) sources.set(src, null);
  }
  for (const asset of doc.assets) if (asset.kind !== 'motion-graphic') add(asset);
  for (const timeline of doc.timelines) for (const item of timeline.items) {
    add({ src: item.src, sourceRevision: item.sourceRevision, sourceContentHash: item.sourceContentHash });
    if (item.denoisedSrc) add({ src: item.denoisedSrc });
  }
  return sources;
}
