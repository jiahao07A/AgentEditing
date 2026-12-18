import { msToFrame, type TranscriptWord } from './types';
import { sourceFramesToTimelineFrames, sourceWindowForTimelineRange } from '../editor/sourceLimit';

// Video plays the original media window continuously. Deleted transcript words
// are still audible, so only caption overrides should hide them.
export interface MediaWindowItem {
  startFrame: number;
  durationInFrames: number;
  srcInFrame?: number;
  playbackRate?: number;
}

/** video file: all words in the window (timeline ms) - displayed when heard, transcript deletion will not be involved. */
export function projectMediaWindowWords(
  words: TranscriptWord[],
  fps: number,
  item: MediaWindowItem,
) {
  const window = sourceWindowForTimelineRange(item, 0, item.durationInFrames);
  const out: TranscriptWord[] = [];
  const indices: number[] = [];
  for (let i = 0; i < words.length; i++) {
    const wS = msToFrame(words[i].start, fps);
    const wE = msToFrame(words[i].end, fps);
    if (wE <= window.startFrame || wS >= window.endFrame) continue; // outside the window
    const fromF = item.startFrame + sourceFramesToTimelineFrames(item, Math.max(wS, window.startFrame) - window.startFrame);
    const toF = item.startFrame + sourceFramesToTimelineFrames(item, Math.min(wE, window.endFrame) - window.startFrame);
    const start = (fromF / fps) * 1000;
    out.push({ text: words[i].text, start, end: Math.max(start + 1, (toF / fps) * 1000), speaker: words[i].speaker });
    indices.push(i);
  }
  return { words: out, indices };
}

export function mediaWindowWords(words: TranscriptWord[], fps: number, item: MediaWindowItem): TranscriptWord[] {
  return projectMediaWindowWords(words, fps, item).words;
}

/** Source word index (wordOverrides key) with the same set of survival rules as mediaWindowWords. */
export function mediaWindowKeptIndices(
  words: TranscriptWord[],
  fps: number,
  item: MediaWindowItem,
): number[] {
  return projectMediaWindowWords(words, fps, item).indices;
}
