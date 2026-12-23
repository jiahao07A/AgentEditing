import type { AgentContext } from '../context';
import { trackAlias, type TimelineItem, type TrackId } from '../../editor/types';
import { transcriptSourceIn } from '../../editor/voiceEdits';
import { hasOperationalTranscript, type TranscriptWord } from '../../transcript/types';
import { findPhrase } from './transcript-find';

type Args = Record<string, unknown>;

// audio clip on a track, optionally requiring an attached transcript
export function trackClip(ctx: AgentContext, track: TrackId, needTranscript: boolean): TimelineItem | null {
  return ctx.getState().items.find((it) =>
    (it.kind === 'audio' || it.kind === 'video') && it.track === track && it.src && (!needTranscript || hasOperationalTranscript(it))) ?? null;
}

interface ListedGap {
  gapIndex: number;
  afterWordIndex: number;
  gapSeconds: number;
  appliedSeconds: number;
  removed: boolean;
  beforeText: string;
  afterText: string;
}

/** Gaps between consecutive kept words (same rules as UI Gap rows). */
export function listGapsOnClip(it: TimelineItem, minGapSeconds = 0.25): ListedGap[] {
  const words = it.transcript ?? [];
  if (words.length < 2) return [];
  const del = new Set(it.deletedWordIdx ?? []);
  const kept = words.map((w, i) => ({ w, i })).filter((x) => !del.has(x.i));
  const minMs = Math.max(0, minGapSeconds * 1000);
  const caps = it.gapCapsMs ?? {};
  const out: ListedGap[] = [];
  for (let k = 1; k < kept.length; k++) {
    const prev = kept[k - 1]!;
    const cur = kept[k]!;
    const rawMs = Math.max(0, cur.w.start - prev.w.end);
    const key = String(cur.i);
    const hasCap = Object.prototype.hasOwnProperty.call(caps, key);
    const appliedMs = hasCap ? Math.min(rawMs, Math.max(0, caps[key]!)) : rawMs;
    const removed = hasCap && (caps[key] ?? 0) <= 30;
    if (rawMs < minMs && !removed && !hasCap) continue;
    out.push({
      gapIndex: out.length,
      afterWordIndex: cur.i,
      gapSeconds: Math.round((rawMs / 1000) * 100) / 100,
      appliedSeconds: Math.round((appliedMs / 1000) * 100) / 100,
      removed,
      beforeText: words.slice(Math.max(0, prev.i - 2), prev.i + 1).map((w) => w.text).join(''),
      afterText: words.slice(cur.i, Math.min(words.length, cur.i + 3)).map((w) => w.text).join(''),
    });
  }
  return out;
}

export function resolveAfterWordIndex(
  it: TimelineItem,
  args: Args,
  gaps: ListedGap[],
): { afterWordIndex: number } | { error: string } {
  if (typeof args.afterWordIndex === 'number' && Number.isFinite(args.afterWordIndex)) {
    const i = Math.round(args.afterWordIndex);
    if (i <= 0 || i >= (it.transcript?.length ?? 0)) {
      return { error: `afterWordIndex ${i} out of range (1..${(it.transcript?.length ?? 1) - 1})` };
    }
    return { afterWordIndex: i };
  }
  if (typeof args.gapIndex === 'number' && Number.isFinite(args.gapIndex)) {
    const g = gaps[Math.round(args.gapIndex)];
    if (!g) return { error: `gapIndex ${args.gapIndex} out of range (0..${Math.max(0, gaps.length - 1)})` };
    return { afterWordIndex: g.afterWordIndex };
  }
  if (typeof args.afterText === 'string' && args.afterText.trim()) {
    const m = findPhrase(it.transcript!, args.afterText);
    if (!m) return { error: `afterText not found: ${args.afterText}` };
    // gap is immediately before the first word of the match
    if (m.start <= 0) return { error: 'afterText matches the start of the transcript; no gap before it' };
    return { afterWordIndex: m.start };
  }
  return { error: 'provide afterWordIndex, gapIndex, or afterText to locate the gap' };
}

export function lockedTrack(ctx: AgentContext, track: TrackId): { error: string } | undefined {
  const state = ctx.getState();
  return state.tracks?.[track]?.locked ? { error: `track ${trackAlias(state, track)} is locked` } : undefined;
}

// Draft commands update immediately. Live commands update the context on the next render.
export async function confirmEdit(ctx: AgentContext, timeline: string, item: TimelineItem, accepted: (next: TimelineItem) => boolean) {
  for (let attempt = 0; attempt <= 50; attempt++) {
    if (ctx.getDoc().activeTimelineId !== timeline) break;
    const next = ctx.getState().items.find(candidate => candidate.id === item.id);
    if (!next || next.src !== item.src) break;
    if (accepted(next)) return next;
    if (attempt < 50) await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw Error('Edit blocked or not confirmed. Check locked linked tracks and re-read the project before retrying.');
}

export async function checkedEdit(ctx: AgentContext, item: TimelineItem, dispatch: () => void,
  accepted: (next: TimelineItem) => boolean) {
  const timeline = ctx.getDoc().activeTimelineId;
  dispatch();
  try {
    return await confirmEdit(ctx, timeline, item, accepted);
  } catch {
    return null;
  }
}

export const rejectedEdit = (itemId: string) => ({
  error: 'Edit blocked or not confirmed. Check locked linked tracks and re-read the project before retrying.', itemId,
});

export async function applyTranscript(ctx: AgentContext, timeline: string, item: TimelineItem, words: TranscriptWord[]) {
  const state = ctx.getState();
  if (ctx.getDoc().activeTimelineId !== timeline || state.items.find(it => it.id === item.id) !== item ||
      state.tracks?.[item.track]?.locked || transcriptSourceIn(item, state.fps) === null) {
    throw Error('Clip changed, locked or cannot preserve its edited source window');
  }
  ctx.commands.setItemTranscript(item.id, words);
  await confirmEdit(ctx, timeline, item, next => next.transcript !== item.transcript &&
    next.transcript?.length === words.length && words.every((w, i) => w.text === next.transcript?.[i]?.text));
}
