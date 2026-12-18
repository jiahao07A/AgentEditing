import type { TimelineItem } from './types';
import { msToFrame, type TranscriptWord } from '../transcript/types';
import { editedStreamFrames, itemEditOpts, itemWindow, keptSegments, splitClipTranscript } from '../transcript/edit';
import { alignedWords, hasVoiceEdits, naturalOrder, type VoiceBounds } from '../transcript/voiceTiming';
import { hasOperationalTranscript } from '../transcript/types';
import { editedDuration } from './reducerTimelineHelpers';

type SpokenClip = TimelineItem & { transcript: TranscriptWord[] };

/** A fresh transcript cannot encode holes or reordering in the current playback window. */
export function transcriptSourceIn(item: TimelineItem, fps: number): number | undefined | null {
  // A relink has already switched to continuous source coordinates.
  if (item.transcriptStale) return item.srcInFrame;
  if (item.kind !== 'audio' || !hasOperationalTranscript(item) || !hasVoiceEdits(item)) return item.srcInFrame;
  const parts = keptSegments(item.transcript, new Set(item.deletedWordIdx), fps, 0, {
    ...itemEditOpts(item), window: itemWindow(item),
  });
  if (!parts.length || parts.some((part, i) => i > 0 && part.srcStartFrame !== parts[i - 1]!.srcEndFrame)) return null;
  const start = parts[0]!.srcStartFrame;
  const span = parts.at(-1)!.srcEndFrame - start;
  return Math.abs(span - item.durationInFrames * (item.playbackRate ?? 1)) < 1e-7 ? start : null;
}
type VoicePatch = Pick<TimelineItem, 'durationInFrames' | 'agentVoiceBounds' | 'srcInFrame'>;

export function isChronologicalAudio(item: SpokenClip) {
  return item.kind === 'audio' && naturalOrder(item.transcriptPlayOrder, item.transcript.length);
}
export function splitWordsAtSource(item: SpokenClip, fps: number, frame: number) {
  const split = splitClipTranscript(item, fps, frame, 'source');
  if (item.kind !== 'audio' || !split) return split;
  // 宿主把跨切点的词分给左段。仅裁短切片副本，恢复该词时不会覆盖右段。
  const words = split.left.transcript!,
    last = words.at(-1);
  const end = (frame * 1000) / fps;
  if (last && last.start < end && last.end > end) words[words.length - 1] = { ...last, end };
  return split;
}
// 旧版删词后未记录边界的整段从首词开始。第一次编辑或拆分时将
// 隐式跳过的片头换成明确入点，否则右半段会再次播放这几帧。
function legacyLeadIn(item: SpokenClip, fps: number) {
  if (item.srcInFrame || item.agentVoiceBounds || !item.deletedWordIdx?.length || item.deletedWordIdx.includes(0)) return 0;
  return Math.max(0, msToFrame(item.transcript[0]!.start, fps));
}

// 拆分沿用实际播放分段的倍率。分别记录原片位置和删词后的入点。
export function splitVoiceWindow(item: SpokenClip, left: TimelineItem, right: TimelineItem, fps: number) {
  const rate = item.playbackRate ?? 1;
  if (!isChronologicalAudio(item)) return;
  const lead = legacyLeadIn(item, fps);
  if (lead) {
    left.srcInFrame = lead;
    right.srcInFrame = lead + left.durationInFrames * rate;
  }
  if (rate === 1) return;
  const window = itemWindow(item)!,
    deleted = new Set(item.deletedWordIdx),
    opts = itemEditOpts(item);
  const parts = keptSegments(item.transcript, deleted, fps, 0, { ...opts, window });
  const frame = left.durationInFrames;
  const part = parts.find((p) => frame >= p.fromFrame && frame < p.fromFrame + p.durFrames);
  if (!part) return;
  const source = part.srcStartFrame + (frame - part.fromFrame) * (part.playbackRate ?? rate);
  const raw = keptSegments(item.transcript, deleted, fps, 0, { ...opts, window: { ...window, rate: 1 } });
  const match = raw.find((p) => source >= p.srcStartFrame && source < p.srcEndFrame);
  if (!match) return;
  const cut = lead + window.startFrame + match.fromFrame + (source - match.srcStartFrame);
  const saved = item.agentVoiceBounds;
  const valid = saved?.fps === fps && saved.src === item.src && !saved.complex;
  const start = lead + window.startFrame,
    end = start + window.durFrames;
  const from = valid && start === saved.at ? saved.from : raw[0].srcStartFrame;
  const to =
    valid && Math.abs(start + item.durationInFrames * rate - saved.stop) < 1e-7 ? saved.to : raw.at(-1)!.srcEndFrame;
  const common = { fps, src: item.src, empty: false };
  left.agentVoiceBounds = {
    ...common,
    from,
    to: source,
    at: start,
    stop: start + frame * rate,
    projectedEnd: cut,
    split: { length: cut - start, frames: frame, phase: window.phase },
  };
  right.srcInFrame = cut;
  right.agentVoiceBounds = {
    ...common,
    from: source,
    to,
    at: cut,
    stop: cut + right.durationInFrames * rate,
    projectedEnd: end,
    split: { length: end - cut, frames: right.durationInFrames, phase: (window.phase ?? 0) + cut - start - frame * rate },
  };
}
export function editVoiceWindow(item: SpokenClip, deleted: Set<number>, fps: number, target: SpokenClip): VoicePatch {
  const prior = item.agentVoiceBounds;
  if (prior?.split?.ranges && prior.src === item.src && prior.fps === fps &&
      prior.at === (item.srcInFrame ?? 0) &&
      Math.abs(prior.stop - prior.at - item.durationInFrames * (item.playbackRate ?? 1)) < 1e-7) {
    return reorderedWindow(target, deleted, fps, prior.from, prior.to, prior.split);
  }
  // 重排以前的窗口保存原片坐标，取消重排时只投影一次。
  if (!isChronologicalAudio(item)) {
    const saved = item.agentVoiceBounds;
    if (
      saved?.complex &&
      saved.src === item.src &&
      saved.fps === fps &&
      saved.at === (item.srcInFrame ?? 0) &&
      // 早期重排记录的 stop 为时间线帧，尚未保存 projectedEnd。
      Math.abs(saved.stop - saved.at - item.durationInFrames * (saved.projectedEnd == null ? 1 : (item.playbackRate ?? 1))) < 1e-7
    ) {
      if (isChronologicalAudio(target)) {
        // 保存的是原片坐标，直接投影一次，避免重复扣除或补回停顿。
        return projectVoiceWindow(target, deleted, fps, saved.from, saved.to, undefined, saved.split);
      }
      return reorderedWindow(target, deleted, fps, saved.from, saved.to, saved.split);
    }
    return { agentVoiceBounds: undefined, durationInFrames: editedDuration(target, deleted, fps) };
  }
  const words = item.transcript,
    opts = itemEditOpts(item);
  const before = keptSegments(words, new Set(item.deletedWordIdx), fps, 0, opts);
  const tail = Math.round((alignedWords(words, fps).at(-1)!.end * fps) / 1000);
  // 窗口起点若刚好落在删词切口，取右侧第一帧。原片起点保留为零。
  function source(frame: number) {
    if (!frame) return 0;
    for (const p of before) if (frame < p.fromFrame + p.durFrames) return p.srcStartFrame + frame - p.fromFrame;
    const last = before.at(-1);
    return tail + frame - (last ? last.fromFrame + last.durFrames : 0);
  }
  const start = (item.srcInFrame ?? 0) + legacyLeadIn(item, fps);
  const rate = item.playbackRate ?? 1;
  const stop = start + item.durationInFrames * rate;
  // 删词后多个原片位置可能映射到同一帧。只复用仍匹配的边界，
  // 拆分和手动裁剪改变的那一侧按当前窗口重新换算。
  const saved = item.agentVoiceBounds;
  const valid = saved?.fps === fps && saved.src === item.src;
  // 小数倍速拆分后，左右段分别乘再求和会有浮点误差。
  const from = valid && Math.abs(saved.at - start) < 1e-7 ? saved.from : source(start);
  const to = valid && Math.abs(saved.stop - stop) < 1e-7 ? saved.to : source(stop);
  // 重排只暂时改变播放顺序，恢复时仍需沿用拆分分配的帧数。
  const split = valid && saved.from === from && saved.to === to ? saved.split : undefined;
  if (!isChronologicalAudio(target)) {
    return reorderedWindow(target, deleted, fps, from, to, split);
  }
  return projectVoiceWindow(target, deleted, fps, from, to, tail, split);
}

// 可见语段已经按原片区间裁剪，重排后的流应从零播放，不能再扣掉旧入点。
function reorderedWindow(
  target: SpokenClip,
  deleted: Set<number>,
  fps: number,
  from: number,
  to: number,
  split?: VoiceBounds['split'],
): VoicePatch {
  const rate = target.playbackRate ?? 1;
  const opts = { ...itemEditOpts(target), orderBounds: { from, to } };
  const projectedEnd = editedStreamFrames(target.transcript, deleted, fps, opts);
  const durationInFrames = split?.ranges && Math.abs(projectedEnd - split.length) < 1e-7
    ? split.frames : Math.max(1, Math.round(projectedEnd / rate));
  return {
    srcInFrame: 0,
    durationInFrames,
    agentVoiceBounds: {
      from, to, at: 0, stop: durationInFrames * rate, complex: !isChronologicalAudio(target),
      projectedEnd, empty: projectedEnd <= 0, fps, src: target.src, split,
    },
  };
}

function projectVoiceWindow(
  target: SpokenClip,
  deleted: Set<number>,
  fps: number,
  from: number,
  to: number,
  tail?: number,
  split?: VoiceBounds['split'],
): VoicePatch {
  const words = target.transcript,
    rate = target.playbackRate ?? 1;
  const start = target.srcInFrame ?? 0;
  const originalTail = tail ?? Math.round((alignedWords(words, fps).at(-1)!.end * fps) / 1000);
  const after = keptSegments(words, deleted, fps, 0, itemEditOpts(target));
  function project(frame: number) {
    let length = 0;
    for (const p of after) {
      if (frame <= p.srcStartFrame) return length;
      if (frame < p.srcEndFrame) return length + frame - p.srcStartFrame;
      length += p.durFrames;
    }
    return length + Math.max(0, frame - originalTail);
  }
  const next = project(from);
  const projectedEnd = project(to);
  const length = (projectedEnd - next) / rate;
  // 拆分时已经分摊了舍入误差。恢复相同的播放长度时保留当时分到的帧数。
  const durationInFrames =
    split && Math.abs(projectedEnd - next - split.length) < 1e-7 ? split.frames : Math.max(1, Math.round(length));
  // 清除文字剪辑不会撤销拆分。只靠整数时长无法还原小数源帧。
  const agentVoiceBounds =
    split || deleted.size || target.silenceFrames != null || Object.keys(target.gapCapsMs ?? {}).length
      ? {
          from,
          to,
          at: next,
          stop: next + durationInFrames * rate,
          projectedEnd,
          empty: length <= 0,
          fps,
          src: target.src,
          split,
        }
      : undefined;
  return { ...(next !== start ? { srcInFrame: next } : {}), durationInFrames, agentVoiceBounds };
}
