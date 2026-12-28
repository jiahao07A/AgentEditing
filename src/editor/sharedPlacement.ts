import type { Select, SharedSource } from '../../shared/shared-bins.js';
import type { MediaAsset, ProjectDoc, TimelineItem } from './types.js';
import { activeTimeline } from './projectTypes.js';
import { timelineDuration, timelineTrackIds, trackKind } from './timelineTypes.js';
import { sourceRevisionOf } from './mediaSourceRevision.js';
import { appendPoolAsset } from './mediaAssetUsage.js';

export interface Placement {
  task: string;
  shot: string;
  baseline: string;
  project: string;
  itemId: string;
  replace?: string;
  select: Select;
  source: SharedSource;
  from: number;
  to: number;
  sourceIn: number;
  reason: string;
  line: string;
  auto: boolean;
  group?: string;
}

export function compatible(a: MediaAsset, source: SharedSource) {
  const b = source.asset;
  return (
    !a.importPending &&
    a.kind === b.kind &&
    a.src === b.src &&
    a.sourceContentHash === b.sourceContentHash &&
    sourceRevisionOf(a) === sourceRevisionOf(b) &&
    (!a.sharedSource || a.sharedSource.stamp === source.stamp)
  );
}

export function registerSource(doc: ProjectDoc, source: SharedSource, selection: Select) {
  const existing = doc.assets.find((a) => compatible(a, source));
  if (existing) {
    // Reuse the master without losing attribution or relaxing a previous restriction.
    if (existing.sharedSource && (!existing.sharedSource.selection.portable || selection.portable))
      return { doc, asset: existing };
    const asset = { ...existing, sharedSource: { id: source.id, stamp: source.stamp, selection } };
    return { doc: { ...doc, assets: doc.assets.map((a) => a === existing ? asset : a) }, asset };
  }
  const fps = activeTimeline(doc).fps;
  const asset: MediaAsset = {
    ...source.asset,
    id: 'shared-' + source.id,
    sourceRevision: sourceRevisionOf(source.asset),
    durationInFrames: Math.round((source.asset.durationInFrames * fps) / source.fps),
    sharedSource: { id: source.id, stamp: source.stamp, selection },
  };
  if (doc.assets.some((a) => a.id === asset.id)) throw Error('工程素材版本已改变，请先核对');
  return { doc: appendPoolAsset(doc, asset), asset };
}

/** Edit a project-local usage record, never publish an asset into shared bins. */
export function setProjectLicense(doc: ProjectDoc, source: SharedSource, selection: Select) {
  const current = doc.assets.find((a) => a.id === source.asset.id);
  if (!source.stamp || !current || !compatible(current, source) ||
    (current.sharedSource && !current.sharedSource.local) || selection.source !== source.id)
    throw Error('原片或来源信息已变化，请重新核对');
  const pin = { id: source.id, stamp: source.stamp, selection, local: true };
  const assets = doc.assets.map((a) => a === current ? { ...a, sharedSource: pin } : a);
  const timelines = doc.timelines.map((t) => ({
    ...t, items: t.items.map((i) =>
      i.sourceAssetId === current.id && i.src === current.src &&
      (!i.sharedSelect || i.sharedSelect.id === selection.id)
        ? { ...i, sharedSelect: selection } : i),
  }));
  return { ...doc, assets, timelines };
}

function independent(item: TimelineItem, doc: ProjectDoc) {
  const t = activeTimeline(doc);
  if (
    t.tracks?.[item.track]?.locked ||
    t.tracks?.[item.track]?.hidden ||
    item.multicamGroupId ||
    t.linkGroups?.some((g) => g.itemIds.includes(item.id)) ||
    t.transitions?.some((x) => x.incomingItemId === item.id || x.outgoingItemId === item.id) ||
    item.transcript?.length ||
    item.deletedWordIdx?.length ||
    item.transcriptPlayOrder?.length ||
    (item.playbackRate ?? 1) !== 1 ||
    item.speedSpan !== undefined
  )
    throw Error('该镜头已锁定、关联或变速，无法安全替换');
}

export function usableRange(item: TimelineItem, fps: number) {
  if (
    item.multicamGroupId ||
    item.deletedWordIdx?.length ||
    item.transcriptPlayOrder?.length ||
    item.silenceFrames !== undefined ||
    item.gapCapsMs ||
    (item.playbackRate ?? 1) !== 1 ||
    !['video', 'audio', 'image'].includes(item.kind)
  )
    throw Error('仅支持可确定原片区间的恒速片段');
  const start = item.srcInFrame ?? 0;
  return { inSec: start / fps, outSec: (start + item.durationInFrames) / fps };
}

export function reviewClip(doc: ProjectDoc, id: string, action: 'lock' | 'remove') {
  const t = activeTimeline(doc);
  const item = t.items.find((i) => i.id === id);
  if (!item?.broll || t.tracks?.[item.track]?.locked) throw Error('镜头已变化或轨道已锁定');
  if (action === 'remove') {
    independent(item, doc);
    if (item.broll.locked) throw Error('请先解锁补画面');
  }
  const items =
    action === 'remove'
      ? t.items.filter((i) => i !== item)
      : t.items.map((i) => (i !== item ? i : { ...item, broll: { ...item.broll!, locked: !item.broll!.locked } }));
  const next = { ...t, items };
  if (action === 'remove') {
    if (timelineDuration(t) !== timelineDuration(next)) throw Error('移除后将改变时间线总长');
    if (next.selectedId === id) next.selectedId = null;
    next.selectedIds = next.selectedIds?.filter((x) => x !== id);
  }
  return { ...doc, timelines: doc.timelines.map((x) => (x === t ? next : x)) };
}

/** Rebuild each selected intent from its own dependencies. Never replay a cumulative document. */
export function placeShared(doc: ProjectDoc, plan: Placement, manualTrack?: string): ProjectDoc {
  const { source, select, from, to, sourceIn, itemId, replace } = plan;
  const { asset, doc: registered } = registerSource(doc, source, select);
  const t = activeTimeline(registered);
  const { fps } = t;
  const duration = to - from;
  const image = asset.kind === 'image';
  const agent = manualTrack === undefined;
  if (
    source.id !== select.source ||
    select.archived ||
    !['audio', 'image', 'video'].includes(asset.kind) ||
    (agent && asset.kind === 'audio') ||
    ![from, to, sourceIn].every(Number.isSafeInteger) ||
    from < 0 ||
    duration <= 0 ||
    (agent && to > timelineDuration(t)) ||
    (!image &&
      (sourceIn < Math.ceil((select.inSec - select.head) * fps - 1e-6) ||
        sourceIn + duration > Math.floor((select.outSec + select.tail) * fps + 1e-6) ||
        sourceIn + duration > asset.durationInFrames))
  )
    throw Error('源窗不足或落点越界');
  const old = replace ? t.items.find((i) => i.id === replace) : undefined;
  if (replace) {
    if (
      !old ||
      !old.broll ||
      old.broll.locked ||
      old.startFrame !== from ||
      old.durationInFrames !== duration ||
      old.id !== itemId ||
      !t.tracks?.[old.track]?.muted
    )
      throw Error('只能换指定的静音补画面');
    independent(old, doc);
  } else if (t.items.some((i) => i.id === itemId)) throw Error('该镜头已写入');
  if (
    agent &&
    t.items.some((i) => i.id !== replace && i.broll && i.startFrame < to && from < i.startFrame + i.durationInFrames)
  )
    throw Error('该位置已有补画面，请指定要替换的镜头');
  const order = timelineTrackIds(t);
  const expectedKind = asset.kind === 'audio' ? 'audio' : 'video';
  const track = old?.track ?? manualTrack ?? 'V-broll-' + plan.task;
  const create = !order.includes(track);
  const flags = t.tracks?.[track];
  if (
    (!agent && create) ||
    (!create && (trackKind(t, track) !== expectedKind || flags?.locked || flags?.hidden || (agent && !flags?.muted)))
  )
    throw Error('轨道类型、锁或静音状态冲突');
  if (
    t.items.some(
      (i) => i.id !== replace && i.track === track && i.startFrame < to && from < i.startFrame + i.durationInFrames,
    )
  )
    throw Error('此处已有镜头，不执行覆盖或波纹移动');
  if (create) {
    const bottom = order.findLastIndex((id) => trackKind(t, id) === 'video');
    order.splice(Math.max(0, bottom), 0, track);
  }
  const item: TimelineItem = {
    ...old,
    id: itemId,
    startFrame: from,
    durationInFrames: duration,
    track,
    name: select.name,
    kind: asset.kind as 'image' | 'video' | 'audio',
    src: asset.src,
    sourceAssetId: asset.id,
    sourceRevision: sourceRevisionOf(asset),
    sourceContentHash: asset.sourceContentHash,
    originalFilePath: asset.originalFilePath,
    sourceFilename: asset.sourceFilename,
    width: asset.width,
    height: asset.height,
    srcInFrame: image ? 0 : sourceIn,
    volume: agent ? 0 : 1,
    sharedSelect: select,
    ...(agent ? { broll: { task: plan.task, shot: plan.shot, line: plan.line, reason: plan.reason } } : {}),
  };
  if (item.keyframes?.volume) {
    item.keyframes = { ...item.keyframes };
    delete item.keyframes.volume;
  }
  const next = {
    ...t,
    ...(create
      ? {
          trackOrder: order,
          tracks: { ...t.tracks, [track]: { kind: 'video' as const, muted: true, name: '口播补画面' } },
        }
      : {}),
    items: old ? t.items.map((i) => (i === old ? item : i)) : [...t.items, item],
  };
  if (agent && timelineDuration(next) !== timelineDuration(t)) throw Error('不能改变口播总长');
  return { ...registered, timelines: registered.timelines.map((timeline) => (timeline === t ? next : timeline)) };
}
