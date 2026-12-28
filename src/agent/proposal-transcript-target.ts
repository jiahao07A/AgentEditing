import type { AtomicAction } from '../editor/reduce';
import { activeTimeline, type ProjectDoc, type TimelineItem } from '../editor/types';

function transcriptContext(item: TimelineItem) {
  const bounds = item.agentVoiceBounds;
  return [
    // The reducers below use ordered words or speaker labels. Older transcription
    // actions can allocate fresh IDs on replay while preserving that context.
    item.transcript?.map(word => [word.text, word.start, word.end, word.speaker ?? null]) ?? [],
    item.transcriptStale === true,
    item.deletedWordIdx ?? [],
    item.transcriptPlayOrder ?? [],
    item.silenceFrames,
    item.cutPadFrames ?? 0,
    Object.entries(item.gapCapsMs ?? {}).sort(([left], [right]) => left.localeCompare(right)),
    item.kind, item.src, item.srcInFrame ?? 0, item.durationInFrames, item.playbackRate ?? 1,
    bounds && [
      bounds.src, bounds.fps, bounds.from, bounds.to, bounds.at, bounds.stop,
      bounds.projectedEnd, bounds.empty, bounds.complex,
      bounds.split && [
        bounds.split.length, bounds.split.frames, bounds.split.phase,
        bounds.split.ranges?.map(range => [range.from, range.to]),
      ],
    ],
  ];
}

function variantContext(item: TimelineItem) {
  return item.variants?.map(variant => [
    variant.id, variant.lang, variant.kind, variant.label, variant.words.map(word => [word.i, word.text]),
  ]) ?? [];
}

/** Reject transcript edits whose source words or edited playback window changed. */
export function sameTranscriptTarget(edit: AtomicAction, before: ProjectDoc, current: ProjectDoc): boolean {
  switch (edit.type) {
    case 'setItemTranscript':
    case 'setItemVariants':
    case 'toggleWord':
    case 'deleteWords':
    case 'cleanScript':
    case 'setGapCap':
    case 'setTranscriptPlayOrder':
    case 'clearEdits':
    case 'fixTranscriptWord':
    case 'renameSpeaker':
      break;
    default:
      return true;
  }

  const original = activeTimeline(before);
  const live = activeTimeline(current);
  const originalItem = original.items.find(item => item.id === edit.id);
  const liveItem = live.items.find(item => item.id === edit.id);
  if (!originalItem || !liveItem || original.fps !== live.fps) return false;
  if (originalItem === liveItem) return true;
  // Both operations replace existing variants. Other edits preserve them.
  if ((edit.type === 'setItemTranscript' || edit.type === 'setItemVariants')
      && JSON.stringify(variantContext(originalItem)) !== JSON.stringify(variantContext(liveItem))) return false;
  return JSON.stringify(transcriptContext(originalItem)) === JSON.stringify(transcriptContext(liveItem));
}
