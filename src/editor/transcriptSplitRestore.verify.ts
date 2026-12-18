// Split-with-reorder + word-restore: the split of a speech-block-reordered audio clip must
// partition IN THE PLAYED STREAM (each half keeps its own play order and source spans), and
// restoring a word at a packed seam must ripple followers instead of being silently dropped.
// Reducer-level, deterministic.
// npx tsx src/editor/transcriptSplitRestore.verify.ts
import assert from 'node:assert/strict';
import { reduce } from './reduce';
import { itemEditOpts, itemWindow, projectRetimedWords } from '../transcript/edit';
import { transcriptSegments } from '../export/fcpxml';
import type { TimelineItem, TimelineState } from './types';
import type { TranscriptWord } from '../transcript/types';

const fps = 30;
// 10 words, one per second, 900 ms long: wN starts at source frame N*30.
const words = (n: number): TranscriptWord[] =>
  Array.from({ length: n }, (_, i) => ({ text: `w${i}`, start: i * 1000, end: i * 1000 + 900 }));

const item = (over: Partial<TimelineItem>): TimelineItem => ({
  id: 'a', track: 'A1', startFrame: 0, durationInFrames: 297, kind: 'audio',
  name: 'a', src: 'x', ...over,
});
const stateOf = (items: TimelineItem[]): TimelineState => ({
  fps, width: 1920, height: 1080, selectedId: null,
  trackOrder: ['V1', 'A1'],
  tracks: { V1: { kind: 'video' }, A1: { kind: 'audio' } },
  items,
});
const byId = (s: TimelineState, id: string): TimelineItem => s.items.find((it) => it.id === id)!;
const txt = (it: TimelineItem): string => projectRetimedWords(it.transcript ?? [],
  new Set(it.deletedWordIdx), fps, 0, { ...itemEditOpts(it), window: itemWindow(it) })
  .words.map((word) => word.text).join(',');
const renderedSpans = (it: TimelineItem): string => {
  const start = it.srcInFrame ?? 0;
  const segs = transcriptSegments(it, fps);
  return segs ? segs.map((seg) => `${seg.srcStartFrame}-${seg.srcEndFrame}`).join(' ')
    : `${start}-${start + it.durationInFrames}`;
};

// ── BUG 4: splitting a speech-block-reordered clip must keep the reordered audio ──────
// 10 words, playOrder = [5,6,7,0,1,2,3,4,8,9], split at frame 120. The rendered stream is
// 150-237, 0-147, 240-297 (291 frames); the first 120 frames of it are 150-237 + 0-33 and
// the remaining 171 are 33-147 + 240-297. Before the fix the halves played 0-117 / 120-291
// (chronological audio replacing the reordered blocks; totals still added up, so the UI
// showed nothing wrong).
{
  const s = stateOf([item({ durationInFrames: 291, transcript: words(10), transcriptPlayOrder: [5, 6, 7, 0, 1, 2, 3, 4, 8, 9] })]);
  const out = reduce(s, { type: 'split', id: 'a', atFrame: 120, newId: 'a2' });
  const left = byId(out, 'a');
  const right = byId(out, 'a2');
  assert.deepEqual([left.durationInFrames, right.durationInFrames], [120, 171], 'a split still tiles the clip exactly');
  assert.equal(left.durationInFrames + right.durationInFrames, 291, 'halves frame sum matches the original clip');
  assert.equal(renderedSpans(left), '150-237 0-33', 'left half plays the first 120 frames of the REORDERED stream');
  assert.equal(renderedSpans(right), '33-147 240-297', 'right half plays the remaining 171 frames of the REORDERED stream');
  assert.deepEqual(left.transcriptPlayOrder, [5, 6, 7, 0, 1], 'left half re-encodes its slice of the play order');
  assert.deepEqual(right.transcriptPlayOrder, [0, 1, 2, 3, 7, 8], 'right half re-encodes its slice of the play order');
}
{
  // Splits that land on a word boundary still partition in the played stream; a half whose
  // source slice IS exactly its played set collapses to chronological (undefined order).
  const s = stateOf([item({ durationInFrames: 291, transcript: words(10), transcriptPlayOrder: [5, 6, 7, 0, 1, 2, 3, 4, 8, 9] })]);
  const out = reduce(s, { type: 'split', id: 'a', atFrame: 87, newId: 'a2' }); // w5..w7 end at 87
  assert.equal(renderedSpans(byId(out, 'a')), '150-237', 'left = the w5..w7 block');
  assert.equal(renderedSpans(byId(out, 'a2')), '0-147 240-297', 'right = the rest of the reordered stream');
  assert.deepEqual(byId(out, 'a').transcriptPlayOrder, [5, 6, 7], 'left keeps its (non-identity) order');
  assert.equal(byId(out, 'a').srcInFrame, 0, 'word-aligned cut needs no window trim');
}
{
  // The played set of a half can be exactly its source slice: then the order is identity and
  // collapses to undefined — byte-identical when replayed (w8..w9 after the w0..w4 block).
  const s = stateOf([item({ durationInFrames: 291, transcript: words(10), transcriptPlayOrder: [5, 6, 7, 0, 1, 2, 3, 4, 8, 9] })]);
  const out = reduce(s, { type: 'split', id: 'a', atFrame: 234, newId: 'a2' }); // w0..w4 end at 234
  assert.equal(renderedSpans(byId(out, 'a')), '150-237 0-147', 'left = first reordered block + middle block');
  assert.equal(renderedSpans(byId(out, 'a2')), '240-297', 'right = exactly w8..w9');
  assert.equal(byId(out, 'a2').transcriptPlayOrder, undefined, 'identity order collapses to chronological');
  assert.equal(byId(out, 'a2').srcInFrame, 240, 'chronological right resumes at the absolute media frame');
}

// ── no-playOrder split path is byte-identical ─────────────────────────────────────────
{
  // Classic word-driven audio split at 120: the cut maps through the EDITED stream (w0
  // deleted → boundary lands at source 150), so left = w0..w4, right = w5..w9.
  const s = stateOf([item({ durationInFrames: 270, deletedWordIdx: [0], transcript: words(10) })]);
  const out = reduce(s, { type: 'split', id: 'a', atFrame: 120, newId: 'a2' });
  assert.deepEqual([byId(out, 'a').durationInFrames, byId(out, 'a2').durationInFrames], [120, 150]);
  assert.equal(txt(byId(out, 'a')), 'w1,w2,w3,w4', 'visible left words omit deleted w0');
  assert.deepEqual(byId(out, 'a').deletedWordIdx, [0], 'left keeps the deletion state (word 0 deleted)');
  assert.equal(txt(byId(out, 'a2')), 'w5,w6,w7,w8,w9', 'right = words after the edited-stream cut (unchanged partition)');
  assert.equal(renderedSpans(byId(out, 'a')), '30-150');
  assert.equal(renderedSpans(byId(out, 'a2')), '150-300', 'preserve three tail frames');
  assert.equal(byId(out, 'a').transcriptPlayOrder, undefined);
  assert.equal(byId(out, 'a2').transcriptPlayOrder, undefined);
  assert.equal(byId(out, 'a2').srcInFrame, 120, 'right resumes at its cut in the edited stream');
}
{
  // An EXPLICIT identity play order is a non-reorder in disguise and must behave like the
  // classic split (not shift the partition).
  const s = stateOf([item({ durationInFrames: 291, transcript: words(10), transcriptPlayOrder: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] })]);
  const out = reduce(s, { type: 'split', id: 'a', atFrame: 120, newId: 'a2' });
  assert.equal(renderedSpans(byId(out, 'a')), '0-120', 'identity order preserves the pause before the cut');
  assert.equal(renderedSpans(byId(out, 'a2')), '120-291', 'identity order: right is the chronological tail, as before');
}

// ── BUG 5: restoring a word at a packed seam ripples followers instead of silent no-op ─
// The clip grows from 270 back to 297 frames; the follower butt-joined at 270 must be
// pushed to 297 — the same ripple `setSpeed` performs via contiguousFollowers. Before the
// fix the overlap guard discarded the whole action: reduce() returned the identical state.
{
  const a = item({ durationInFrames: 270, deletedWordIdx: [0], transcript: words(10) });
  const b = { ...item({ id: 'b', startFrame: 270, durationInFrames: 60 }), transcript: undefined, deletedWordIdx: undefined };
  const s = stateOf([a, b]);
  const out = reduce(s, { type: 'toggleWord', id: 'a', idx: 0 });
  assert.notEqual(out, s, 'the restore must no longer be silently rejected');
  assert.equal(byId(out, 'a').durationInFrames, 300, 'restore 30 frames, including the gap and preserving the existing tail');
  assert.deepEqual(byId(out, 'a').deletedWordIdx, [], 'deletion cleared');
  assert.equal(byId(out, 'b').startFrame, 300, 'butt-joined follower pushed by the growth delta (30 frames)');
}
{
  // With room ahead of the follower nothing needed rippling and nothing moved.
  const a = item({ durationInFrames: 270, deletedWordIdx: [0], transcript: words(10) });
  const b = { ...item({ id: 'b', startFrame: 400, durationInFrames: 60 }), transcript: undefined, deletedWordIdx: undefined };
  const out = reduce(stateOf([a, b]), { type: 'toggleWord', id: 'a', idx: 0 });
  assert.equal(byId(out, 'a').durationInFrames, 300, 'with room the restore always applied');
  assert.equal(byId(out, 'b').startFrame, 400, 'gap boundary respected — the follower is not dragged');
}
{
  // A gap smaller than the growth is not a boundary: the clip the grown edge would
  // overlap moves by the delta; a clip past the new end stays where it is.
  const a = item({ durationInFrames: 270, deletedWordIdx: [0], transcript: words(10) });
  const b = { ...item({ id: 'b', startFrame: 280, durationInFrames: 60 }), transcript: undefined, deletedWordIdx: undefined };
  const c = { ...item({ id: 'c', startFrame: 400, durationInFrames: 60 }), transcript: undefined, deletedWordIdx: undefined };
  const out = reduce(stateOf([a, b, c]), { type: 'toggleWord', id: 'a', idx: 0 });
  assert.equal(byId(out, 'a').durationInFrames, 300, 'restore applied');
  assert.equal(byId(out, 'b').startFrame, 310, 'an overlapping follower is pushed by the growth delta');
  assert.equal(byId(out, 'c').startFrame, 400, 'a clip past the new end is not dragged');
}
{
  // clearEdits takes the same ripple path.
  const a = item({ durationInFrames: 270, deletedWordIdx: [0], transcript: words(10) });
  const b = { ...item({ id: 'b', startFrame: 270, durationInFrames: 60 }), transcript: undefined, deletedWordIdx: undefined };
  const out = reduce(stateOf([a, b]), { type: 'clearEdits', id: 'a' });
  assert.notEqual(out, undefined, 'clearEdits is not discarded at a packed seam');
  assert.equal(byId(out, 'a').durationInFrames, 300);
  assert.equal(byId(out, 'b').startFrame, 300, 'clearEdits ripples the same as toggleWord');
}
{
  // The SHRINK path is untouched: deleting a word leaves the vacated gap (the follower is
  // NOT pulled left), preserving the pre-existing behaviour byte-for-byte.
  const a = item({ durationInFrames: 297, transcript: words(10) });
  const b = { ...item({ id: 'b', startFrame: 297, durationInFrames: 60 }), transcript: undefined, deletedWordIdx: undefined };
  const out = reduce(stateOf([a, b]), { type: 'toggleWord', id: 'a', idx: 0 });
  assert.equal(byId(out, 'a').durationInFrames, 267, 'deleting word 0 shortens the stream to 267');
  assert.equal(byId(out, 'b').startFrame, 297, 'shortening must not drag the follower (gap opens, as before)');
}

// The script panel reorders visible words. A trimmed head must not be subtracted
// from this list again, nor can a straddling word leak from the other half.
{
  const transcript = words(5).map((word) => ({ ...word, end: word.end + 100 }));
  const s = stateOf([item({ durationInFrames: 150, transcript })]);
  const edited = reduce(s, { type: 'deleteWords', id: 'a', idxs: [1] });
  const cut = reduce(edited, { type: 'split', id: 'a', atFrame: 45, newId: 'b' });
  const shuffled = reduce(cut, { type: 'setTranscriptPlayOrder', id: 'b', playOrder: [4, 3, 2] });
  const right = byId(shuffled, 'b');
  assert.equal(right.durationInFrames, 75, 'reordering does not trim the right half a second time');
  assert.equal(renderedSpans(right), '120-150 90-120 75-90');
  assert.equal(txt(right), 'w4,w3,w2');
  const second = reduce(shuffled, { type: 'setTranscriptPlayOrder', id: 'b', playOrder: [3, 4, 2] });
  assert.equal(renderedSpans(byId(second, 'b')), '90-150 75-90');
  const saved = JSON.parse(JSON.stringify(second));
  const reset = reduce(saved, { type: 'setTranscriptPlayOrder', id: 'b', playOrder: null });
  assert.equal(renderedSpans(byId(reset, 'b')), '75-150');
  assert.equal(byId(reset, 'b').durationInFrames, 75);
  assert.deepEqual(byId(reset, 'a'), byId(saved, 'a'));
}

// A split inside a pause keeps the two pieces of the pause. A trimmed word
// played later in the order must not regain the part outside the source window.
{
  const s = stateOf([item({ durationInFrames: 145, srcInFrame: 5, transcript: words(5) })]);
  const shuffled = reduce(s, { type: 'setTranscriptPlayOrder', id: 'a', playOrder: [3, 4, 1, 2, 0] });
  const split = reduce(shuffled, { type: 'split', id: 'a', atFrame: 28, newId: 'b' });
  assert.equal(renderedSpans(byId(split, 'a')), '90-118');
  assert.equal(renderedSpans(byId(split, 'b')), '118-147 30-87 5-27');
  assert.equal(txt(byId(split, 'a')), 'w3');
  assert.equal(txt(byId(split, 'b')), 'w4,w1,w2,w0');
}

// An out-of-window word in an Agent's order cannot split an audible run.
{
  const s = stateOf([item({ durationInFrames: 115, srcInFrame: 35, transcript: words(5) })]);
  const shuffled = reduce(s, { type: 'setTranscriptPlayOrder', id: 'a', playOrder: [1, 0, 2, 3, 4] });
  assert.equal(renderedSpans(byId(shuffled, 'a')), '35-147');
  const cut = reduce(shuffled, { type: 'split', id: 'a', atFrame: 1, newId: 'b' });
  assert.equal(renderedSpans(byId(cut, 'b')), '36-147');
  const gap = reduce(shuffled, { type: 'split', id: 'a', atFrame: 23, newId: 'b' });
  assert.equal(renderedSpans(byId(gap, 'a')), '35-58');
  assert.equal(renderedSpans(byId(gap, 'b')), '58-147');
}

// A cut in a reordered word belongs to each half independently. Clearing edits
// sorts that half's runs, never reviving material owned by the other half.
{
  const transcript = words(5).map((word) => ({ ...word, end: word.end + 100 }));
  const s = stateOf([item({ durationInFrames: 150, transcript })]);
  const order = reduce(s, { type: 'setTranscriptPlayOrder', id: 'a', playOrder: [1, 0, 2, 3, 4] });
  const pair = reduce(order, { type: 'split', id: 'a', atFrame: 45, newId: 'b' });
  const saved = JSON.parse(JSON.stringify(pair));
  const cleared = reduce(saved, { type: 'clearEdits', id: 'a' });
  assert.equal(renderedSpans(byId(cleared, 'a')), '0-15 30-60');
  assert.deepEqual(byId(cleared, 'b'), byId(saved, 'b'));
  const both = reduce(cleared, { type: 'clearEdits', id: 'b' });
  assert.equal(renderedSpans(byId(both, 'b')), '15-30 60-150');
  assert.equal(txt(byId(both, 'b')), 'w0,w2,w3,w4');
  for (const id of ['a', 'b']) {
    const deleted = reduce(saved, { type: 'deleteWords', id, idxs: [0] });
    const restored = reduce(deleted, { type: 'toggleWord', id, idx: 0 });
    assert.deepEqual(restored.items.map(renderedSpans), pair.items.map(renderedSpans));
    assert.deepEqual(restored.items.map((it) => it.durationInFrames), [45, 105]);
  }
}

// A legacy edited stream starts at the first word, three frames into the file.
// Splitting it must never replay that lead-in or discard three frames at the end.
for (const rate of [1, 2]) {
  const legacy = item({
    playbackRate: rate, durationInFrames: 108 / rate, deletedWordIdx: [1],
    transcript: words(5).map((word) => ({ ...word, start: word.start + 100 })),
  });
  const s = stateOf([legacy]);
  assert.equal(renderedSpans(legacy), '3-27 63-147');
  const out = reduce(s, { type: 'split', id: 'a', atFrame: 30 / rate, newId: 'b' });
  assert.equal(renderedSpans(byId(out, 'a')), '3-27 63-69');
  assert.equal(renderedSpans(byId(out, 'b')), '69-147', 'legacy split resumes exactly at the cut');
  const restored = reduce(out, { type: 'clearEdits', id: 'b' });
  const right = byId(restored, 'b');
  assert.equal(right.srcInFrame, 69);
  assert.equal(right.durationInFrames, 78 / rate);
}

// A restore may push its immediate follower into the next clip. Continue until
// the first gap large enough to absorb the growth, regardless of array order.
{
  const a = item({ durationInFrames: 270, deletedWordIdx: [0], transcript: words(10) });
  const b = item({ id: 'b', startFrame: 270, durationInFrames: 60 });
  const c = item({ id: 'c', startFrame: 330, durationInFrames: 45 });
  const d = item({ id: 'd', startFrame: 405, durationInFrames: 45 });
  const out = reduce(stateOf([a, c, d, b]), { type: 'clearEdits', id: 'a' });
  assert.equal(byId(out, 'a').durationInFrames, 300, 'restoring a word with two followers must apply');
  assert.deepEqual(['b', 'c', 'd'].map((id) => byId(out, id).startFrame), [300, 360, 405]);
}

// A restored phrase must not silently desynchronize a paired picture and sound.
{
  const a = item({ durationInFrames: 270, deletedWordIdx: [0], transcript: words(10) });
  const b = item({ id: 'b', startFrame: 270, durationInFrames: 60 });
  const video = item({ id: 'picture', track: 'V1', kind: 'video', startFrame: 270, durationInFrames: 60 });
  const s = stateOf([a, b, video]);
  s.linkGroups = [{ id: 'av', mode: 'sync-lock', anchorItemId: 'b', itemIds: ['b', 'picture'] }];
  const out = reduce(s, { type: 'clearEdits', id: 'a' });
  assert.deepEqual(['b', 'picture'].map((id) => byId(out, id).startFrame), [300, 300]);
  s.tracks!.V1!.locked = true;
  assert.equal(reduce(s, { type: 'clearEdits', id: 'a' }), s, 'locked sync partner blocks the whole ripple');
}

// Text editing must respect the same track lock as trimming, splitting and moving.
{
  const s = stateOf([
    item({ durationInFrames: 270, deletedWordIdx: [0], transcript: words(10) }),
    item({ id: 'b', startFrame: 270, durationInFrames: 60 }),
  ]);
  s.tracks!.A1!.locked = true;
  for (const action of [
    { type: 'deleteWords', id: 'a', idxs: [1] },
    { type: 'toggleWord', id: 'a', idx: 0 },
    { type: 'setGapCap', id: 'a', afterWordIndex: 2, maxMs: 0 },
    { type: 'cleanScript', id: 'a', removeFillers: false, silenceFrames: 0 },
    { type: 'clearEdits', id: 'a' },
    { type: 'setTranscriptPlayOrder', id: 'a', playOrder: [2, 1] },
    { type: 'setItemTranscript', id: 'a', words: words(2) },
    { type: 'fixTranscriptWord', id: 'a', wordIndex: 1, text: 'changed' },
    { type: 'setItemDenoise', id: 'a', denoisedSrc: 'new.wav' },
    { type: 'reorderTrackItems', track: 'A1', orderedIds: ['b', 'a'] },
  ] satisfies Parameters<typeof reduce>[1][]) {
    assert.equal(reduce(s, action), s, `locked track rejects ${action.type} without an undo step`);
  }
  assert.equal(reduce(s, { type: 'select', id: 'a' }).selectedId, 'a', 'locked items remain selectable');
}

console.log('transcriptSplitRestore.verify: OK');
