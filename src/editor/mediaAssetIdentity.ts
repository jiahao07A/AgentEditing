import type { MediaAsset, TimelineItem } from './types.js';

type SourceIdentity = Pick<TimelineItem, 'kind' | 'name' | 'src' | 'sourceAssetId' | 'sourceAssetDetached' | 'templateId'>;

/** Resolve a single pool master while honoring explicit links and detachments. */
export function resolveTimelineItemAsset(
  item: SourceIdentity,
  assets: readonly MediaAsset[],
): MediaAsset | undefined {
  if (item.sourceAssetId) return assets.find(asset => asset.id === item.sourceAssetId);
  if (item.sourceAssetDetached) return undefined;
  if (item.kind === 'motion-graphic' && item.templateId) {
    const template = assets.find(asset => asset.id === item.templateId);
    if (template) return template;
  }
  if (!item.src) return undefined;
  const sameSource = assets.filter(asset => asset.src === item.src);
  if (sameSource.length === 1) return sameSource[0];
  const sameName = sameSource.filter(asset => asset.name === item.name);
  return sameName.length === 1 ? sameName[0] : undefined;
}
