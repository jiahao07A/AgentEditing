import { maintainLinkGroups } from './linkGroups.js';
import { reconcileTimelineCaptionReferences } from '../captions/reconcileSources.js';
import { resolveTimelineItemAsset } from './mediaAssetIdentity.js';
import { normalizeSha256Hash } from '../../shared/content-hash.js';
import { restrictedSelection } from '../../shared/shared-bins.js';
import type { MediaAsset, ProjectDoc, Timeline, TimelineItem } from './types.js';

/** Resolve a timeline clip to one pool master without guessing across duplicate sources. */
export function timelineItemAssetId(
  item: TimelineItem,
  assets: readonly MediaAsset[],
): string | undefined {
  return resolveTimelineItemAsset(item, assets)?.id;
}

export function timelineItemUsesAsset(
  item: TimelineItem,
  asset: MediaAsset,
  assets: readonly MediaAsset[],
): boolean {
  return timelineItemAssetId(item, assets) === asset.id;
}

/** Agent relinks affect every sequence, including stored multicam angles. */
export function hasLockedAssetReferences(
  doc: Pick<ProjectDoc, 'assets' | 'timelines'>,
  asset: MediaAsset,
): boolean {
  return doc.timelines.some(timeline => {
    const locked = (item: TimelineItem) => timeline.tracks?.[item.track]?.locked === true
      && timelineItemUsesAsset(item, asset, doc.assets);
    return timeline.items.some(locked)
      || timeline.multicamGroups?.some(group => group.angles.some(angle => locked(angle.source)));
  });
}

export function mediaAssetReferenceCounts(
  doc: Pick<ProjectDoc, 'assets' | 'timelines'>,
): Map<string, number> {
  const used = new Map<string, number>();
  const count = (item: TimelineItem) => {
    const id = timelineItemAssetId(item, doc.assets);
    if (id) used.set(id, (used.get(id) ?? 0) + 1);
  };
  for (const timeline of doc.timelines) {
    for (const item of timeline.items) count(item);
    for (const group of timeline.multicamGroups ?? []) {
      for (const angle of group.angles) count(angle.source);
    }
  }
  return used;
}

export function usedMediaAssetIds(doc: Pick<ProjectDoc, 'assets' | 'timelines'>): Set<string> {
  return new Set(mediaAssetReferenceCounts(doc).keys());
}

export function mapTimelineAssetItems(
  timeline: Timeline,
  asset: MediaAsset,
  assets: readonly MediaAsset[],
  map: (item: TimelineItem) => TimelineItem,
): Timeline {
  return mapTimelineItems(timeline, (item) => timelineItemUsesAsset(item, asset, assets) ? map(item) : item);
}

function mapTimelineItems(timeline: Timeline, map: (item: TimelineItem) => TimelineItem): Timeline {
  let changed = false;
  const mapOne = (item: TimelineItem): TimelineItem => {
    const next = map(item);
    if (next !== item) changed = true;
    return next;
  };
  const items = timeline.items.map(mapOne);
  const multicamGroups = timeline.multicamGroups?.map((group) => {
    const angles = group.angles.map((angle) => {
      const source = mapOne(angle.source);
      return source === angle.source ? angle : { ...angle, source };
    });
    return angles.every((angle, index) => angle === group.angles[index]) ? group : { ...group, angles };
  });
  return changed ? { ...timeline, items, ...(multicamGroups ? { multicamGroups } : {}) } : timeline;
}

export function removeAssetFromTimeline(
  timeline: Timeline,
  asset: MediaAsset,
  assets: readonly MediaAsset[],
): Timeline {
  return removeAssetsFromTimeline(timeline, new Set([asset.id]), assets);
}

const SOURCE_IDENTITY_FIELDS = [
  'originalFilePath', 'sourceFilename', 'sourceContentHash', 'sourceRevision',
  'sourceTimecode', 'captureClock', 'sourceSize', 'sourceModifiedAt',
] as const satisfies readonly (keyof MediaAsset & keyof TimelineItem)[];

/** A first import can restore a missing link. A new alias must preserve existing decisions. */
export function appendPoolAsset(project: ProjectDoc, asset: MediaAsset): ProjectDoc {
  const hasAlias = asset.src && project.assets.some(existing => existing.src === asset.src);
  const sources = new Set([asset.src]);
  const timelines = hasAlias
    ? project.timelines.map(timeline => preserveTimelinePoolIdentity(timeline, project.assets, sources))
    : project.timelines;
  return { ...project, assets: [...project.assets, asset], timelines };
}

/** Use the more restrictive selection when a clip and its master both carry a license. */
export function effectiveSharedSelection(item: TimelineItem, asset?: MediaAsset) {
  const selection = asset && asset.src === item.src ? asset.sharedSource?.selection : undefined;
  const snapshot = item.sharedSelect;
  if (!selection) return snapshot;
  if (!snapshot || (!restrictedSelection(snapshot) && restrictedSelection(selection))) return selection;
  if (snapshot.source !== selection.source && snapshot.portable === selection.portable) return selection;
  return snapshot;
}

type SourceFileIdentity = Pick<MediaAsset, 'src' | 'originalFilePath' | 'sourceContentHash'>;

/** A preview URL may serve multiple distinct source files. */
function sharesSourceFile(a: SourceFileIdentity, b: SourceFileIdentity): boolean {
  if (!a.src || a.src !== b.src) return false;
  const aHash = normalizeSha256Hash(a.sourceContentHash);
  const bHash = normalizeSha256Hash(b.sourceContentHash);
  const samePath = a.originalFilePath && b.originalFilePath && a.originalFilePath === b.originalFilePath;
  if (aHash && bHash && aHash !== bHash) return false;
  if (a.originalFilePath && b.originalFilePath && !samePath) return false;
  return Boolean((aHash && aHash === bHash) || samePath);
}

/** Preserve an existing restriction when a confirmed source alias remains in the pool. */
export function poolAssetsAfterRemoval(project: ProjectDoc, removed: MediaAsset, preserveShared: boolean): MediaAsset[] {
  const remaining = project.assets.filter(asset => asset.id !== removed.id);
  if (!preserveShared || !restrictedSelection(removed.sharedSource?.selection)) return remaining;
  return remaining.map(asset => !asset.sharedSource && sharesSourceFile(asset, removed)
    ? { ...asset, sharedSource: removed.sharedSource } : asset);
}

/** Retain a removed master’s identity and file metadata on its placed clips. */
export function preservePoolClips(project: ProjectDoc, asset: MediaAsset): Timeline[] {
  if (!asset.src) return project.timelines;
  const sources = new Set([asset.src]);
  return project.timelines.map(timeline => {
    const preserved = preserveTimelinePoolIdentity(timeline, project.assets, sources);
    return mapTimelineItems(preserved, (item) => {
      if (item.src !== asset.src) return item;
      const linked = timelineItemUsesAsset(item, asset, project.assets);
      const master = resolveTimelineItemAsset(item, project.assets);
      const restrictedAlias = restrictedSelection(asset.sharedSource?.selection) && sharesSourceFile({
        src: item.src,
        originalFilePath: item.originalFilePath ?? master?.originalFilePath,
        sourceContentHash: item.sourceContentHash ?? master?.sourceContentHash,
      }, asset);
      const selection = linked || restrictedAlias
        ? effectiveSharedSelection(item, asset) : item.sharedSelect;
      const clip = selection !== item.sharedSelect ? { ...item, sharedSelect: selection } : item;
      if (!linked) return clip;
      const missing = SOURCE_IDENTITY_FIELDS.filter(field => item[field] === undefined && asset[field] !== undefined);
      return missing.length ? { ...clip, ...Object.fromEntries(missing.map(field => [field, asset[field]])) } : clip;
    });
  });
}

/** Freeze legacy links and ambiguous identities before changing the pool candidates for a URL. */
export function preserveTimelinePoolIdentity(
  timeline: Timeline,
  assets: readonly MediaAsset[],
  sources: ReadonlySet<string>,
): Timeline {
  if (!sources.size) return timeline;
  return mapTimelineItems(timeline, (item) => {
    if (!item.src || !sources.has(item.src) || item.sourceAssetId || item.sourceAssetDetached) return item;
    const sourceAssetId = timelineItemAssetId(item, assets);
    return sourceAssetId ? { ...item, sourceAssetId } : { ...item, sourceAssetDetached: true };
  });
}

export function removeAssetsFromTimeline(
  timeline: Timeline,
  ids: ReadonlySet<string>,
  assets: readonly MediaAsset[],
): Timeline {
  const matches = (item: TimelineItem) => {
    const id = timelineItemAssetId(item, assets);
    return id !== undefined && ids.has(id);
  };
  const removedIds = new Set(timeline.items
    .filter(matches)
    .map((item) => item.id));
  let removedMulticamAngle = false;
  const collapsedMulticamGroupIds = new Set<string>();
  const multicamGroups = timeline.multicamGroups?.flatMap((group) => {
    const angles = group.angles.filter((angle) => (
      !removedIds.has(angle.itemId)
      && !matches(angle.source)
    ));
    if (angles.length !== group.angles.length) removedMulticamAngle = true;
    if (angles.length === group.angles.length) return [group];
    if (angles.length < 2) {
      collapsedMulticamGroupIds.add(group.id);
      return [];
    }
    const angleIds = new Set(angles.map((angle) => angle.id));
    const firstAngleId = angles[0]!.id;
    return [{
      ...group,
      angles,
      referenceAngleId: angleIds.has(group.referenceAngleId) ? group.referenceAngleId : firstAngleId,
      masterAngleId: angleIds.has(group.masterAngleId) ? group.masterAngleId : firstAngleId,
      evidence: group.evidence.filter((entry) => angleIds.has(entry.angleId)),
      decisions: group.decisions?.filter((entry) => angleIds.has(entry.angleId)),
    }];
  });
  if (removedIds.size === 0 && !removedMulticamAngle) return timeline;
  const items = timeline.items.flatMap((item) => {
    if (removedIds.has(item.id)) return [];
    if (!item.multicamGroupId || !collapsedMulticamGroupIds.has(item.multicamGroupId)) return [item];
    const next = { ...item };
    delete next.multicamGroupId;
    delete next.multicamAngleId;
    return [next];
  });
  const remainingIds = new Set(items.map((item) => item.id));
  const selectedIds = (timeline.selectedIds ?? (timeline.selectedId ? [timeline.selectedId] : []))
    .filter((id) => remainingIds.has(id));
  return reconcileTimelineCaptionReferences({
    ...timeline,
    items,
    transitions: timeline.transitions?.filter((transition) => (
      !removedIds.has(transition.incomingItemId)
      && !removedIds.has(transition.outgoingItemId)
    )),
    linkGroups: maintainLinkGroups(timeline.linkGroups, remainingIds),
    multicamGroups: multicamGroups?.length ? multicamGroups : undefined,
    selectedIds,
    selectedId: selectedIds[selectedIds.length - 1] ?? null,
  });
}
