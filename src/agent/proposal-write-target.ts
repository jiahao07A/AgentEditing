import type { AtomicAction } from '../editor/reduce';
import { activeTimeline, type ProjectDoc, type Timeline } from '../editor/types';

export type TimelineFields = Pick<Timeline, 'id' | 'name' | 'width' | 'height' | 'fit'>;

/** The checkpoint already has the draft output. Keep only the original tab
 * metadata needed to decide whether a rename or resize can still be replayed. */
export function originalTimelineFields(doc: ProjectDoc): TimelineFields[] {
  return doc.timelines.map(({ id, name, width, height, fit }) =>
    ({ id, name, width, height, ...(fit !== undefined && { fit }) }));
}

/** Both the browser and offline store read this optional v1 checkpoint field. */
export function validTimelineFields(value: unknown): value is TimelineFields[] {
  if (!Array.isArray(value)) return false;
  const ids = new Set<string>();
  for (const tab of value) {
    if (!tab || typeof tab.id !== 'string' || !tab.id || ids.has(tab.id)
      || typeof tab.name !== 'string' || !Number.isFinite(tab.width) || !Number.isFinite(tab.height)
      || (tab.fit !== undefined && tab.fit !== 'contain' && tab.fit !== 'cover')) return false;
    ids.add(tab.id);
  }
  return true;
}

function canvasUnchanged(edit: Extract<AtomicAction, { type: 'setCanvas' | 'tl.retarget' }>,
  before: TimelineFields, current: TimelineFields) {
  return before.width === current.width && before.height === current.height
    && (edit.fit === undefined || (before.fit ?? 'contain') === (current.fit ?? 'contain'));
}

/** Older changed checkpoints do not have the original values. Do not infer
 * them from the live timeline or from the proposed output. */
export function canReplayTabEdit(edit: AtomicAction, original: readonly TimelineFields[] | undefined,
  current: ProjectDoc, activeId: string): boolean {
  if (edit.type === 'tl.create' || edit.type === 'tl.switch') return true;
  if (edit.type !== 'tl.rename' && edit.type !== 'tl.retarget' && edit.type !== 'setCanvas') return false;
  const id = edit.type === 'setCanvas' ? activeId : edit.id;
  const prior = original?.find(tab => tab.id === id);
  const live = current.timelines.find(tab => tab.id === id);
  if (!prior || !live) return false;
  return edit.type === 'tl.rename' ? prior.name === live.name : canvasUnchanged(edit, prior, live);
}

function fields(value: object | undefined, patch: object) {
  const source = value as Record<string, unknown> | undefined;
  return Object.keys(patch).map(key => source?.[key]);
}

/** Read only fields the action replaces. A manual color adjustment, for
 * example, need not invalidate an Agent edit of a title's text. */
export function automaticWriteTarget(edit: AtomicAction, doc: ProjectDoc): unknown {
  const scene = activeTimeline(doc);
  switch (edit.type) {
    case 'tl.rename':
      return doc.timelines.find(tab => tab.id === edit.id)?.name;
    case 'tl.retarget':
    case 'setCanvas': {
      const tab = edit.type === 'setCanvas' ? scene : doc.timelines.find(tab => tab.id === edit.id);
      return tab && [tab.width, tab.height, edit.fit === undefined ? undefined : (tab.fit ?? 'contain')];
    }
    case 'tl.setHidden': return doc.timelines.find(tab => tab.id === edit.id)?.hidden ?? false;
    case 'tl.setFps': return scene.fps;
    case 'track.update': return [fields(scene.tracks?.[edit.track], edit.patch),
      edit.patch.order === undefined ? undefined : scene.trackOrder];
    case 'toggleTrack': return scene.tracks?.[edit.track]?.[edit.flag] ?? false;
    case 'pool.updateAsset': return fields(doc.assets.find(asset => asset.id === edit.id), edit.patch);
    case 'pool.renameFolder': return doc.mediaFolders.find(folder => folder.id === edit.id)?.name;
    case 'pool.moveAssets': return edit.ids.map(id => doc.assets.find(asset => asset.id === id)?.folderId);
    case 'updateWatermark': return fields(scene.watermark, edit.patch);
    case 'updateMarker': return fields(scene.markers?.find(marker => marker.id === edit.id), edit.patch);
    case 'removeMarker': return scene.markers?.find(marker => marker.id === edit.id);
  }
  if (!('id' in edit)) return;
  const clip = scene.items.find(item => item.id === edit.id);
  if (!clip) return;
  switch (edit.type) {
    case 'updateProps': return fields(clip.props, edit.patch);
    case 'setTransform': return fields(clip.transform, edit.patch);
    case 'setFilters': return fields(clip.filters, edit.patch);
    case 'setZoom': return edit.patch ? fields(clip.zoom, edit.patch) : clip.zoom;
    case 'setVolume': return [clip.volume ?? 1, clip.keyframes?.volume];
    case 'setFade': return [clip.fadeInFrames ?? 0, clip.fadeOutFrames ?? 0];
    case 'setBackgroundFill': return [clip.backgroundFill, clip.backgroundFillStrength];
    case 'setItemDenoise': return [clip.denoisedSrc, clip.denoiseStrength];
    case 'setKeyframe':
    case 'removeKeyframe':
    case 'clearKeyframes': return edit.prop ? clip.keyframes?.[edit.prop] : clip.keyframes;
    case 'replaceMedia': return clip;
  }
}
