import type { TimelineState } from '../editor/types';
import type { ExportMediaSourceMap } from '../../shared/export-media-sources';
import { exportSilent } from './nleExportPlan';
import { safeSourceFilename } from '../media/sourceFilename';

export function fcpxmlExportWarnings(state: TimelineState, sources: ExportMediaSourceMap): string[] {
  const warnings = new Set<string>();
  for (const item of state.items) {
    if (!item.src) continue;
    const source = sources[item.src];
    const name = safeSourceFilename(item.sourceFilename) ?? item.name;
    if (!source?.path || source.unverified || (item.originalFilePath && !source.originalPath && source.path !== item.originalFilePath)) {
      warnings.add(`${name}：无法确认原片路径或起始时码，导入后请核对并重新链接。`);
    }
    const usesSound = !exportSilent(item, !!state.tracks?.[item.track]?.muted)
      && (item.kind === 'audio' || (item.kind === 'video' && (!source?.streams || source.streams.audio)));
    if (usesSound && item.keyframes?.volume?.length) warnings.add(`${name}：音量关键帧未写入，请在目标工程中重新设置。`);
    else if (usesSound && (item.volume ?? 1) !== 1) warnings.add(`${name}：音量调整未写入，请重新设置。`);
    if (item.fadeInFrames || item.fadeOutFrames) warnings.add(`${name}：淡入淡出未写入，请重新设置。`);
    if ((item.playbackRate ?? 1) !== 1) warnings.add(`${name}：请核对变速区间和源入点。`);
    if (source?.streams && ((item.kind === 'video' && !source.streams.video)
      || (item.kind === 'audio' && !source.streams.audio))) {
      warnings.add(`${name}：找不到片段对应的媒体流，请核对素材。`);
    }
  }
  return [...warnings];
}
