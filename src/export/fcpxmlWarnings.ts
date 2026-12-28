import { captionTrackEntries, type TimelineItem, type TimelineState } from '../editor/types';
import { volumeAtFrame } from '../editor/keyframes';
import { clipFadeFactor } from '../editor/clipFade';
import { voiceIsolationMix } from '../audio/voiceMix';
import type { ExportMediaSourceMap } from '../../shared/export-media-sources';
import { graphicAudioWarning } from '../../shared/resolve-handoff';
import { exportSilent, interchangeSegments, nleExportState } from './nleExportPlan';
import { mayContainGraphicAudio, motionGraphicRenderKey } from './motionGraphicRefs';
import { safeSourceFilename } from '../media/sourceFilename';
import { conflictingOriginalPath, resourceSource, sameOriginalMediaPath } from './fcpxmlMedia';

interface InterchangeWarnings {
  includeHiddenTracks?: boolean;
  motionGraphicRenderKeys?: readonly string[];
  /** The desktop handoff supplies its own carrier or MOV for every animation. */
  handoff?: boolean;
}

function audibleOverlap(item: TimelineItem, from: number, to: number) {
  let first = from - item.startFrame;
  const last = to - item.startFrame - 1;
  if (clipFadeFactor(first, item.durationInFrames, item.fadeInFrames, item.fadeOutFrames) === 0) first++;
  if (first > last) return false;
  const curve = item.keyframes?.volume;
  if (!curve?.length) return true;
  // Check the overlap boundaries and the keyframes inside it, without scanning every frame.
  return volumeAtFrame(item, first) > 0 || volumeAtFrame(item, last) > 0
    || curve.some(({ frame, value }) => frame > first && frame < last && value > 0);
}

/** CC hides the picture by changing opacity. The embedded audio stays mounted. */
export function graphicsWithAudio(state: TimelineState, includeHiddenTracks = false) {
  return state.items.filter(item => {
    const track = state.tracks?.[item.track];
    return item.kind === 'motion-graphic' && !item.src && !track?.muted
      && (includeHiddenTracks || !track?.hidden) && mayContainGraphicAudio(item);
  });
}

export function fcpxmlExportWarnings(original: TimelineState, sources: ExportMediaSourceMap, options: InterchangeWarnings = {}): string[] {
  const warnings = new Set<string>();
  for (const item of graphicsWithAudio(original, options.includeHiddenTracks)) {
    warnings.add(`${item.name}：${graphicAudioWarning}`);
  }
  const state = nleExportState(original, options.includeHiddenTracks);
  // Playback triggers ducking for the full span of each unmuted anchor with a source.
  const anchors = state.items.filter(item => {
    const track = state.tracks?.[item.track];
    return track?.role === 'anchor' && !track.muted && !!item.src;
  });
  const keys = new Set(options.motionGraphicRenderKeys?.map(key => key.trim()));
  if (state.watermark?.enabled && state.watermark.text) warnings.add('工程水印未写入，请在目标工程中重新添加。');
  const captions = captionTrackEntries(original);
  if (!original.captionsHidden && (captions.length
    ? captions.some(({ id, captions }) => captions?.enabled && (options.includeHiddenTracks || !original.tracks?.[id]?.hidden))
    : original.captions?.enabled)) warnings.add('字幕未写入剪辑工程，请单独导出字幕稿。');
  if (state.transitions?.some(transition => transition.enabled !== false)) warnings.add('转场效果需在目标工程中重新设置。');
  for (const item of state.items) {
    if (!item.src) {
      if (item.kind === 'motion-graphic' && (options.handoff || keys.has(motionGraphicRenderKey(item, state)))) continue;
      warnings.add(`${item.name}：仅保留时间线占位，未写入画面。`);
      continue;
    }
    const segments = interchangeSegments(item, state);
    if (segments?.length === 0) continue;
    const identity = resourceSource(item, state.assets ?? []);
    const located = Object.hasOwn(sources, item.src) ? sources[item.src] : undefined;
    const conflict = conflictingOriginalPath(identity, located);
    const source = conflict ? undefined : located;
    const name = safeSourceFilename(item.sourceFilename) ?? item.name;
    if (conflict) {
      warnings.add(`${name}：原片起始时码未确认，导入后请核对原片及源入点。`);
    } else if (!source?.path || source.unverified
        || (typeof identity.originalFilePath === 'string' && identity.originalFilePath
          && !source.originalPath && !sameOriginalMediaPath(source.path, identity.originalFilePath))) {
      warnings.add(`${name}：无法确认原片路径或起始时码，导入后请核对并重新链接。`);
    }
    const track = state.tracks?.[item.track];
    const usesSound = !exportSilent(item, !!track?.muted)
      && (item.kind === 'audio' || item.kind === 'video') && (!source?.streams || source.streams.audio);
    if (usesSound) {
      const ranges = segments ?? [{ fromFrame: item.startFrame, durFrames: item.durationInFrames }];
      if (item.denoisedSrc && voiceIsolationMix(item.denoiseStrength).wet > 0
        && ranges.some(({ fromFrame, durFrames }) => audibleOverlap(item, fromFrame, fromFrame + durFrames))) {
        warnings.add(`${name}：人声分离未写入，剪辑工程使用原片声音。`);
      }
      if (track?.role === 'follower' && (track.audioRouting?.duckDepthDb ?? -12) !== 0
        && anchors.some(anchor => ranges.some(({ fromFrame, durFrames }) => audibleOverlap(item,
          Math.max(fromFrame, anchor.startFrame),
          Math.min(fromFrame + durFrames, anchor.startFrame + anchor.durationInFrames))))) {
        warnings.add(`${name}：自动闪避未写入，请在目标工程中重新设置。`);
      }
    }
    if (usesSound && item.keyframes?.volume?.length) warnings.add(`${name}：音量关键帧未写入，请在目标工程中重新设置。`);
    else if (usesSound && (item.volume ?? 1) !== 1) warnings.add(`${name}：音量调整未写入，请重新设置。`);
    if (item.fadeInFrames || item.fadeOutFrames) warnings.add(`${name}：淡入淡出未写入，请重新设置。`);
    if (item.kind !== 'audio' && (item.transform || item.zoom || item.filters || item.effects?.length || item.backgroundFill
      || Object.entries(item.keyframes ?? {}).some(([key, curve]) => key !== 'volume' && curve?.length))) {
      warnings.add(`${name}：画面变换或特效未还原，请在目标工程中核对。`);
    }
    if (item.kind === 'svg') warnings.add(`${name}：请确认目标剪辑软件支持 SVG 素材。`);
    if ((item.playbackRate ?? 1) !== 1) warnings.add(`${name}：请核对变速区间和源入点。`);
    if (source?.streams && ((item.kind === 'video' && !source.streams.video)
      || (item.kind === 'audio' && !source.streams.audio))) {
      warnings.add(`${name}：找不到片段对应的媒体流，请核对素材。`);
    }
  }
  return [...warnings];
}
