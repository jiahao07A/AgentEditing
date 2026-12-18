import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { timelineToFcpxml as exportXml, transcriptSegments as segments } from '../export/fcpxml.ts';
import { historyReduce as history } from '../editor/reduce.ts';
import {
  projectRetimedWords as captions,
  itemEditOpts as options,
  itemWindow as windowFor,
  wordTimelineFrame as seekWord,
} from './edit.ts';
import { previewVoiceItem } from '../media/previewMedia.ts';
import * as render from './edit.ts';

const clip = {
  id: 'voice',
  name: 'voice.wav',
  kind: 'audio',
  src: '/voice.wav',
  track: 'a',
  startFrame: 0,
  durationInFrames: 120,
  deletedWordIdx: [],
  transcript: [
    { start: 0, end: 1620 },
    { start: 1580, end: 2000 },
    { start: 3000, end: 4000 },
  ],
};
const state = { fps: 30, width: 1920, height: 1080, tracks: { a: { kind: 'audio' } }, trackOrder: ['a'] };
for (const [overrides, edit] of [
  [{}, false],
  [{ gapCapsMs: {}, transcriptPlayOrder: [0, 1, 2], cutPadFrames: 2 }, false],
  [{ deletedWordIdx: [1] }, true],
  [{ silenceFrames: 0 }, true],
  [{ gapCapsMs: { 2: 0 } }, true],
  [{ transcriptPlayOrder: [2, 0, 1] }, true],
  [{ transcriptPlayOrder: [0, 1] }, true],
]) {
  const item = { ...clip, ...overrides };
  assert.equal(segments(item, 30) !== null, edit);
}
assert.deepEqual(
  segments({ ...clip, deletedWordIdx: [1] }, 30).map((s) => s.srcStartFrame),
  [0, 90],
);
assert.equal(segments({ ...clip, transcriptPlayOrder: [2, 0, 1] }, 30)[0].srcStartFrame, 90);
assert.deepEqual(
  segments({ ...clip, silenceFrames: 0 }, 30).map((s) => [s.srcStartFrame, s.srcEndFrame]),
  [
    [0, 60],
    [90, 120],
  ],
);
for (const nleFormat of ['fcp_xml_resolve', 'fcp_xml']) {
  for (const item of [
    clip,
    { ...clip, startFrame: 17, srcInFrame: 6, durationInFrames: 85 },
    { ...clip, playbackRate: 1.2 },
  ]) {
    const xml = (audio) => exportXml({ ...state, items: [audio] }, { nleFormat });
    const result = xml(item);
    assert.equal(result, xml({ ...item, transcript: undefined }));
    assert.equal(result.match(/<asset-clip /g).length, 1);
    assert.ok(result.includes(`offset="${item.startFrame}/30s" duration="${item.durationInFrames}/30s"`));
    if (item.srcInFrame) assert.ok(result.includes('start="6/30s"'));
    if (item.playbackRate) assert.ok(result.includes('<timeMap>'));
  }
}
function verify(timeline, cuts, deletions) {
  const { fps } = timeline;
  const initial = {
    past: [],
    future: [],
    present: { timelines: [timeline], activeTimelineId: timeline.id, assets: timeline.assets ?? [] },
  };
  const audio = (h) => h.present.timelines[0].items.filter((i) => i.kind === 'audio');
  const [voice] = audio(initial);
  const apply = (h, type, args = {}) => history(h, { type, id: voice.id, ...args });
  const projectWords = (item) => {
    const args = [
      item.transcript,
      new Set(item.deletedWordIdx),
      fps,
      item.startFrame,
      { ...options(item), window: windowFor(item) },
    ];
    const result = captions(...args);
    if (segments(item, fps)) assert.deepEqual(render.keptSegments(...args), segments(item, fps));
    return result;
  };
  const mapped = projectWords(voice);
  assert.deepEqual(
    mapped.indices,
    voice.transcript.map((_, i) => i),
  );
  for (let i = 1; i < mapped.words.length; i++) assert.ok(mapped.words[i].start >= mapped.words[i - 1].end);
  const last = mapped.words.at(-1);
  assert.ok(Math.abs(last.start - voice.transcript.at(-1).start) <= 1000 / fps);
  let h = initial,
    id = voice.id;
  for (const atFrame of cuts) {
    const newId = 'cut' + atFrame;
    h = apply(h, 'split', { atFrame, id, newId });
    id = newId;
  }
  const starts = [0, ...cuts];
  assert.deepEqual(
    audio(h).map((i) => i.srcInFrame ?? 0),
    starts,
  );
  assert.equal(audio(h).flatMap((i) => projectWords(i).words).length, mapped.words.length);
  const xml = exportXml(h.present.timelines[0], { nleFormat: 'fcp_xml_resolve' });
  for (const i of audio(h))
    assert.ok(
      xml.includes(
        `offset="${i.startFrame}/${fps}s" duration="${i.durationInFrames}/${fps}s" start="${i.startFrame}/${fps}s"`,
      ),
    );
  for (let i = 0; i < cuts.length; i++) h = apply(h, 'undo');
  assert.deepEqual(h.present, initial.present);
  const oneCut = apply(initial, 'split', { atFrame: cuts[0], newId: 'right' });
  const right = audio(apply(oneCut, 'deleteWords', { id: 'right', idxs: [0] }))[1];
  assert.equal(segments(right, fps).at(-1).srcEndFrame, voice.durationInFrames);
  assert.ok(right.durationInFrames > voice.durationInFrames - cuts[0] - fps * 2);
  for (const idx of deletions) {
    const changed = apply(initial, 'deleteWords', { idxs: [idx] });
    const [item] = audio(changed);
    assert.deepEqual(audio(apply(changed, 'deleteWords', { idxs: [idx] }))[0], item);
    const parts = segments(item, fps);
    assert.equal(parts.length, 2);
    assert.ok(parts[0].srcEndFrame < parts[1].srcStartFrame);
    assert.equal(parts[1].srcEndFrame, voice.durationInFrames);
    assert.equal(item.durationInFrames, voice.durationInFrames - (parts[1].srcStartFrame - parts[0].srcEndFrame));
    assert.equal(projectWords(item).words.length, mapped.words.length - 1);
    const splitEdited = apply(changed, 'split', { atFrame: cuts[0], newId: 'edited' });
    const sourceFrames = (i) =>
      segments(i, fps).flatMap((p) => Array.from({ length: p.durFrames }, (_, k) => p.srcStartFrame + k));
    assert.deepEqual(audio(splitEdited).flatMap(sourceFrames), sourceFrames(item));
    assert.deepEqual(apply(changed, 'undo').present, initial.present);
    assert.equal(audio(apply(changed, 'clearEdits'))[0].durationInFrames, voice.durationInFrames);
  }
  console.log({ words: mapped.words.length, lastStartMs: last.start, starts, deletions });
}
const sample = {
  ...clip,
  durationInFrames: 185,
  transcript: [
    [0, 700],
    [600, 1300],
    [1200, 2000],
    [2000, 3000],
    [2900, 4100],
    [4300, 5000],
    [5000, 6000],
  ].map(([start, end], i) => ({ start, end, text: String(i) })),
};
verify({ ...state, id: 'test', items: [sample] }, [60, 129], [1, 4]);
function verifyBoundaries() {
  const voice = {
    ...clip,
    durationInFrames: 180,
    transcript: Array.from({ length: 5 }, (_, i) => ({
      start: i * 1000,
      end: (i + 1) * 1000,
      text: String(i),
    })),
  };
  const base = {
    past: [],
    future: [],
    present: { timelines: [{ ...state, id: 't', items: [voice] }], activeTimelineId: 't', assets: [] },
  };
  const apply = (h, type, args) => history(h, { type, id: voice.id, ...args });
  const items = (h) => h.present.timelines[0].items;
  const drop = (h, idx) => apply(h, 'deleteWords', { idxs: [idx] });
  const split = (h, atFrame) => apply(h, 'split', { atFrame, newId: 'right' });
  const tail = drop(base, 4);
  const cut = split(drop(base, 0), 60);
  const clear = apply(cut, 'clearEdits', { id: 'right' });
  const partial = drop(split(base, 35), 1);
  const ranges = (i) =>
    segments(i, 30)?.map((p) => [p.srcStartFrame, p.srcEndFrame]) ?? [
      [i.srcInFrame ?? 0, (i.srcInFrame ?? 0) + i.durationInFrames],
    ];
  assert.deepEqual(
    {
      tail: ranges(items(tail)[0]),
      clear: items(clear).flatMap(ranges),
      partial: ranges(items(partial)[0]),
    },
    {
      tail: [
        [0, 120],
        [150, 180],
      ],
      clear: [
        [30, 90],
        [90, 180],
      ],
      partial: [[0, 30]],
    },
  );
  for (const [type, args] of [
    ['clearEdits', {}],
    ['toggleWord', { idx: 1 }],
  ]) {
    const restored = apply(partial, type, args);
    assert.deepEqual(items(restored).flatMap(ranges), [
      [0, 35],
      [35, 180],
    ]);
    assert.deepEqual(items(restored)[0].deletedWordIdx, []);
  }
  assert.deepEqual(apply(partial, 'undo', {}).present, split(base, 35).present);
  assert.equal(voice.transcript[1].end, 2000);
  const trim = (h, start, end) => apply(h, 'retime', { srcInFrame: start, durationInFrames: end - start });
  const trimmed = apply(drop(trim(base, 0, 35), 1), 'clearEdits', {});
  const secondCut = split(tail, 35);
  const secondDrop = apply(secondCut, 'deleteWords', { id: 'right', idxs: [1] });
  const restoredRight = apply(JSON.parse(JSON.stringify(secondDrop)), 'toggleWord', { id: 'right', idx: 1 });
  const empty = drop(split(base, 30), 0);
  const identity = apply(base, 'setTranscriptPlayOrder', { playOrder: [0, 1, 2, 3, 4] });
  assert.deepEqual(
    {
      trim: ranges(items(trimmed)[0]),
      right: ranges(items(restoredRight)[1]),
      empty: ranges(items(empty)[0]),
      order: ranges(items(identity)[0]),
      drop: ranges(items(drop(identity, 2))[0]),
    },
    {
      trim: [[0, 35]],
      right: [
        [35, 120],
        [150, 180],
      ],
      empty: [],
      order: [[0, 180]],
      drop: [
        [0, 60],
        [90, 180],
      ],
    },
  );
  assert.deepEqual(items(apply(empty, 'clearEdits', {})).flatMap(ranges), [
    [0, 30],
    [30, 180],
  ]);
  const blank = items(empty)[0];
  const halves = items(split(tail, 60));
  assert.deepEqual(
    [1, 2].map((gi) => seekWord(halves[0], { ...voice.transcript[gi], gi }, 30)),
    [30, null],
  );
  const preview = previewVoiceItem(blank, { src: blank.src, url: 'blob:voice' });
  assert.equal(preview.src, 'blob:voice');
  assert.equal(blank.agentVoiceBounds.src, blank.src);
  const indices = (i) => {
    const args = [i.transcript, new Set(i.deletedWordIdx), 30, i.startFrame, { ...options(i), window: windowFor(i) }];
    const mapped = captions(...args);
    return mapped.indices;
  };
  const compressed = apply(trim(base, 0, 150), 'cleanScript', { silenceFrames: 0 });
  const muted = apply(compressed, 'deleteWords', { idxs: [0, 1, 2, 3, 4] });
  const seek = (item, gi) => seekWord(item, { ...item.transcript[gi], gi }, 30);
  assert.deepEqual(
    [
      seek(halves[0], 2),
      seek(halves[1], 1),
      seek(items(tail)[0], 4),
      seek({ ...voice, playbackRate: 2, durationInFrames: 90, startFrame: 7 }, 3),
    ],
    [null, null, null, 52],
  );
  assert.deepEqual(
    {
      cached: windowFor(preview).durFrames,
      compressed: windowFor(items(muted)[0]).durFrames,
      captions: halves.map(indices),
    },
    {
      cached: 0,
      compressed: 0,
      captions: [
        [0, 1],
        [2, 3],
      ],
    },
  );
  const gapped = structuredClone(base);
  items(gapped)[0].transcript[1].end = 1500;
  // v0.2.18 在停顿两端保留原声，奇数帧多留给下一词的起音。
  const leadIn = apply(gapped, 'cleanScript', { silenceFrames: 5 });
  const [speech] = items(leadIn);
  assert.deepEqual(ranges(speech), [
    [0, 47],
    [57, 180],
  ]);
  assert.deepEqual(
    render.keptSegments(speech.transcript, new Set(), 30, 0, {
      ...options(speech),
      window: render.itemWindow(speech),
    }),
    segments(speech, 30),
  );
  assert.deepEqual(items(split(leadIn, 47)).flatMap(ranges), [
    [0, 47],
    [57, 180],
  ]);
  // 视频切点是绝对源帧，不能先扣掉已删除的转写词。
  const video = structuredClone(base);
  video.present.timelines[0].tracks.a.kind = 'video';
  Object.assign(items(video)[0], { kind: 'video', deletedWordIdx: [0] });
  assert.deepEqual(
    items(split(video, 45)).map((i) => i.transcript.map((w) => w.text)),
    [
      ['0', '1'],
      ['2', '3', '4'],
    ],
  );
  const reorderedBlank = apply(apply(base, 'setTranscriptPlayOrder', { playOrder: [2, 1] }), 'deleteWords', {
    idxs: [1, 2],
  });
  function checkSilent(h) {
    const [item] = items(h);
    assert.equal(item.durationInFrames, 1);
    assert.equal(windowFor(item).durFrames, 0);
    assert.equal(render.itemWindow(item).durFrames, 0);
    assert.deepEqual(ranges(item), []);
    for (const nleFormat of ['fcp_xml', 'fcp_xml_resolve'])
      assert.doesNotMatch(exportXml(h.present.timelines[0], { nleFormat }), /<asset-clip /);
  }
  checkSilent(muted);
  checkSilent(reorderedBlank);
  const oneTail = apply(trim(base, 0, 151), 'cleanScript', { silenceFrames: 0 });
  assert.deepEqual(ranges(items(apply(oneTail, 'deleteWords', { idxs: [0, 1, 2, 3, 4] }))[0]), [[150, 151]]);
  for (const [type, args] of [
    ['cleanScript', { silenceFrames: 0 }],
    ['setGapCap', { afterWordIndex: 2, maxMs: 0 }],
  ]) {
    const before = trim(gapped, 10, 90);
    const capped = apply(before, type, args);
    const shuffled = apply(capped, 'setTranscriptPlayOrder', { playOrder: [1, 0, 2, 3, 4] });
    const unshuffled = apply(shuffled, 'setTranscriptPlayOrder', { playOrder: null });
    assert.deepEqual(ranges(items(unshuffled)[0]), ranges(items(capped)[0]));
    assert.deepEqual(ranges(items(apply(unshuffled, 'clearEdits', {}))[0]), [[10, 90]]);
    const gapOnly = apply(trim(gapped, 45, 60), type, args);
    checkSilent(gapOnly);
    assert.deepEqual(ranges(items(apply(gapOnly, 'clearEdits', {}))[0]), [[45, 60]]);
    const right = apply(capped, 'split', { atFrame: 35, newId: 'right' });
    assert.deepEqual(
      {
        trimmed: ranges(items(capped)[0]),
        right: ranges(items(apply(right, 'clearEdits', { id: 'right' }))[1]),
        tail: ranges(items(apply(gapped, type, args))[0]),
      },
      {
        trimmed: [
          [10, 45],
          [60, 90],
        ],
        right: [[60, 90]],
        tail: [
          [0, 45],
          [60, 180],
        ],
      },
    );
    assert.deepEqual(ranges(items(apply(capped, 'clearEdits', {}))[0]), [[10, 90]]);
  }
  assert.equal(windowFor(blank).durFrames, 0);
  assert.deepEqual(
    render.keptSegments(blank.transcript, new Set(blank.deletedWordIdx), 30, 0, {
      ...options(blank),
      window: render.itemWindow(blank),
    }),
    [],
  );
  const cleaned = apply(base, 'cleanScript', { removeFillers: false });
  const moved = trim(drop(base, 1), 10, 150);
  const reordered = apply(base, 'setTranscriptPlayOrder', { playOrder: [1, 0, 2, 3, 4] });
  // 保留上游按播放顺序分配转写词的逻辑，切在第二个播放词内部。
  const reorderedHalves = items(split(reordered, 45));
  assert.equal(reorderedHalves[0].transcript.length, 2);
  assert.deepEqual(reorderedHalves.flatMap(ranges), [
    [30, 60],
    [0, 15],
    [15, 30],
    [60, 150],
  ]);
  const reset = apply(reordered, 'setTranscriptPlayOrder', { playOrder: [0, 1, 2, 3, 4] });
  assert.deepEqual(
    {
      trim: ranges(items(trim(base, 10, 180))[0]),
      moved: ranges(items(moved)[0]),
      clean: ranges(items(cleaned)[0]),
      reset: ranges(items(reset)[0]),
      clear: ranges(items(apply(reordered, 'clearEdits', {}))[0]),
    },
    {
      trim: [[10, 180]],
      moved: [
        [10, 30],
        [60, 180],
      ],
      clean: [[0, 180]],
      reset: [[0, 180]],
      clear: [[0, 180]],
    },
  );
  assert.deepEqual(ranges(items(apply(moved, 'clearEdits', {}))[0]), [[10, 180]]);
  const discontinuous = drop(base, 1);
  assert.equal(apply(discontinuous, 'setItemTranscript', { words: voice.transcript }), discontinuous);
  const refreshed = apply(cut, 'setItemTranscript', { id: 'right', words: voice.transcript });
  assert.deepEqual(items(refreshed).flatMap(ranges), [[30, 90], [90, 180]]);
  assert.deepEqual(apply(refreshed, 'undo').present, cut.present);
  for (const rate of [0.5, 1.25, 1.5, 2]) {
    const raw = structuredClone(base);
    delete items(raw)[0].transcript;
    const sped = apply(apply(raw, 'setSpeed', { rate }), 'setItemTranscript', { words: voice.transcript });
    const edited = drop(sped, 1);
    const i = items(edited)[0];
    assert.equal(i.durationInFrames, 150 / rate);
    assert.deepEqual(ranges(i), [
      [0, 30],
      [60, 180],
    ]);
    const args = [i.transcript, new Set(i.deletedWordIdx), 30, 0, { ...options(i), window: windowFor(i) }];
    assert.deepEqual(render.itemWindow(i), windowFor(i));
    assert.deepEqual(render.keptSegments(...args), segments(i, 30));
    assert.equal(captions(...args).words.at(-1).start, 3000 / rate);
    assert.equal(seek(i, 4), 90 / rate);
    for (const nleFormat of ['fcp_xml', 'fcp_xml_resolve']) {
      const xml = exportXml(edited.present.timelines[0], { nleFormat });
      assert.equal(xml.match(/<timeMap>/g)?.length, 2);
      assert.ok(xml.includes(`offset="${30 / rate}/30s" duration="${120 / rate}/30s"`));
    }
    assert.deepEqual(items(split(edited, 60 / rate)).flatMap(ranges), [
      [0, 30],
      [60, 90],
      [90, 180],
    ]);
    assert.equal(items(apply(edited, 'clearEdits', {}))[0].durationInFrames, 180 / rate);
    const ordered = apply(edited, 'setTranscriptPlayOrder', { playOrder: [1, 0, 2, 3, 4] });
    assert.equal(items(ordered)[0].durationInFrames, 120 / rate);
    assert.equal(items(apply(ordered, 'clearEdits', {}))[0].durationInFrames, 180 / rate);
    const limited = trim(edited, 30, 30 + 120 / rate);
    assert.deepEqual(ranges(items(limited)[0]), [[60, 180]]);
  }
  // 2 倍速删掉奇数帧，时间线取整不能借用下一段的原声，也不能截掉尾音。
  for (const start of [59, 61]) {
    const fast = structuredClone(base);
    Object.assign(items(fast)[0], { playbackRate: 2, durationInFrames: 90 });
    items(fast)[0].transcript[2].start = (start * 1000) / 30;
    if (start === 59) items(fast)[0].transcript[1].end = 1900;
    const edited = drop(fast, 1);
    const [item] = items(edited);
    assert.deepEqual(ranges(item), [
      [0, 30],
      [start, 180],
    ]);
    assert.deepEqual(items(split(edited, 15)).flatMap(ranges), ranges(item));
    const parts = segments(item, 30);
    assert.equal(parts.at(-1).durFrames * (parts.at(-1).playbackRate ?? 2), 180 - start);
    const args = [item.transcript, new Set([1]), 30, 0, { ...options(item), window: windowFor(item) }];
    assert.deepEqual(render.keptSegments(...args), parts);
    for (const nleFormat of ['fcp_xml', 'fcp_xml_resolve']) {
      const xml = exportXml(edited.present.timelines[0], { nleFormat });
      assert.match(xml, /<timept time="[^"]+" value="180\/30s" interp="linear"\/>/);
    }
    assert.equal(items(apply(edited, 'clearEdits', {}))[0].durationInFrames, 90);
  }
  // 31 source frames occupy 16 timeline frames at 2x. The next word starts
  // at source 0, not 1. Splitting must preserve both sample and cue positions.
  const speedOrder = structuredClone(base);
  Object.assign(items(speedOrder)[0], { playbackRate: 2, durationInFrames: 75 });
  items(speedOrder)[0].transcript[0].end = items(speedOrder)[0].transcript[1].start = (29 * 1000) / 30;
  const swapped = apply(speedOrder, 'setTranscriptPlayOrder', { playOrder: [1, 0, 2, 3, 4] });
  const divided = split(swapped, 16);
  assert.deepEqual(items(divided).flatMap(ranges), [[29, 60], [0, 29], [60, 150]]);
  assert.deepEqual(items(divided).flatMap((part) => segments(part, 30).map((p) => p.durFrames)), [16, 14, 45]);
  assert.deepEqual(items(divided).flatMap((part) => render.projectedClipWords(part, 30).words),
    render.projectedClipWords(items(swapped)[0], 30).words);
  assert.deepEqual(apply(divided, 'undo', {}).present, swapped.present);
  for (const nleFormat of ['fcp_xml', 'fcp_xml_resolve']) {
    assert.equal(exportXml(divided.present.timelines[0], { nleFormat }),
      exportXml(swapped.present.timelines[0], { nleFormat }), 'a cut at an existing segment boundary changes no export times');
  }
  let fractionalCuts = 0;
  for (const rate of [1.1, 1.2, 1.3, 1.4, 1.6]) {
    const fast = structuredClone(base);
    Object.assign(items(fast)[0], { playbackRate: rate, durationInFrames: Math.round(180 / rate) });
    items(fast)[0].transcript[2].start = 2033;
    const edited = drop(fast, 1);
    const [item] = items(edited);
    for (let frame = 1; frame < item.durationInFrames; frame++) {
      const halves = split(edited, frame);
      for (const [side, part] of items(halves).entries()) {
        const shuffled = apply(halves, 'setTranscriptPlayOrder', { id: part.id, playOrder: [1, 0, 2, 3, 4] });
        const saved = JSON.parse(JSON.stringify(shuffled));
        const restored = apply(saved, 'setTranscriptPlayOrder', { id: part.id, playOrder: null });
        const cleared = apply(halves, 'clearEdits', { id: part.id });
        const deletedAgain = apply(cleared, 'deleteWords', { id: part.id, idxs: [1] });
        for (const result of [restored, deletedAgain]) {
          checkRestoredPart(items(result)[side], part, `${rate}x cut=${frame} side=${side}`);
        }
      }
      const removed = apply(halves, 'deleteWords', { id: 'right', idxs: [3] });
      const restored = apply(removed, 'toggleWord', { id: 'right', idx: 3 });
      assert.equal(items(restored)[1].durationInFrames, items(halves)[1].durationInFrames);
      const end = segments(items(restored)[1], 30).at(-1).srcEndFrame;
      assert.ok(Math.abs(end - items(fast)[0].durationInFrames * rate) < 1e-7, `${rate}x cut=${frame} end=${end}`);
      fractionalCuts++;
    }
  }
  function checkRestoredPart(back, part, label) {
    assert.equal(back.durationInFrames, part.durationInFrames, label);
    const before = segments(part, 30),
      after = segments(back, 30);
    assert.equal(after.length, before.length, label);
    before.forEach((p, k) => {
      assert.equal(after[k].fromFrame, p.fromFrame, label);
      assert.equal(after[k].durFrames, p.durFrames, label);
      assert.ok(Math.abs(after[k].srcStartFrame - p.srcStartFrame) < 1e-7, label);
      assert.ok(Math.abs(after[k].srcEndFrame - p.srcEndFrame) < 1e-7, label);
    });
  }
  console.log('小数倍速拆分后右段删词并恢复', fractionalCuts, '两侧重排恢复及清除后重删', fractionalCuts * 4);
  let splitChecks = 0;
  // 29 个源帧在 2 倍速占 15 帧，切在删词接缝时右段必须从第 60 帧开始。
  for (const end of [29, 31]) {
    const fast = structuredClone(base);
    const [audio] = items(fast);
    Object.assign(audio, { playbackRate: 2, durationInFrames: 90 });
    audio.transcript[0].end = audio.transcript[1].start = (end * 1000) / 30;
    const edited = drop(fast, 1);
    const halves = split(edited, Math.round(end / 2));
    assert.deepEqual(items(halves).flatMap(ranges), [
      [0, end],
      [60, 180],
    ]);
    for (const id of [voice.id, 'right']) {
      const removed = apply(halves, 'deleteWords', { id, idxs: [3] });
      const restored = apply(removed, 'toggleWord', { id, idx: 3 });
      assert.deepEqual(items(restored).flatMap(ranges), [
        [0, end],
        [60, 180],
      ]);
    }
  }
  const fractional = structuredClone(base);
  Object.assign(items(fractional)[0], { playbackRate: 1.1, durationInFrames: 164 });
  items(fractional)[0].transcript[0].end = (28 * 1000) / 30;
  const halvesAt23 = split(drop(fractional, 1), 23);
  for (const [side, part] of items(halvesAt23).entries()) {
    const id = part.id;
    const cleared = apply(halvesAt23, 'clearEdits', { id });
    const clean = items(cleared)[side];
    const { from, to } = part.agentVoiceBounds;
    const span = ranges(clean);
    assert.equal(span.length, 1);
    assert.ok(Math.abs(span[0][0] - from) < 1e-7 && Math.abs(span[0][1] - to) < 1e-7);
    assert.deepEqual(
      render.keptSegments(clean.transcript, new Set(), 30, clean.startFrame, {
        ...options(clean),
        window: render.itemWindow(clean),
      }),
      segments(clean, 30),
    );
    const again = apply(JSON.parse(JSON.stringify(cleared)), 'deleteWords', { id, idxs: [1] });
    assert.deepEqual(segments(items(again)[side], 30), segments(part, 30));
    for (const nleFormat of ['fcp_xml', 'fcp_xml_resolve'])
      assert.equal(
        exportXml(again.present.timelines[0], { nleFormat }),
        exportXml(halvesAt23.present.timelines[0], { nleFormat }),
      );
  }
  const removedRight = apply(halvesAt23, 'deleteWords', { id: 'right', idxs: [3] });
  const backRight = apply(JSON.parse(JSON.stringify(removedRight)), 'toggleWord', { id: 'right', idx: 3 });
  assert.equal(items(backRight)[1].durationInFrames, 112);
  assert.deepEqual(segments(items(backRight)[1], 30), segments(items(halvesAt23)[1], 30));
  for (const rate of [1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 2, 2.5]) {
    const fast = structuredClone(base);
    Object.assign(items(fast)[0], { playbackRate: rate, durationInFrames: Math.round(180 / rate) });
    for (let start = 61; start < 90; start++) {
      items(fast)[0].transcript[2].start = (start * 1000) / 30;
      const edited = drop(fast, 1);
      const original = segments(items(edited)[0], 30);
      for (let frame = 1; frame < items(edited)[0].durationInFrames; frame++) {
        const joined = [];
        for (const half of items(split(edited, frame))) {
          const parts = segments(half, 30);
          for (const p of parts) {
            const prev = joined.at(-1);
            if (prev && Math.abs(prev[1] - p.srcStartFrame) < 1e-7) prev[1] = p.srcEndFrame;
            else joined.push([p.srcStartFrame, p.srcEndFrame]);
          }
          assert.equal(
            parts.reduce((sum, p) => sum + p.durFrames, 0),
            half.durationInFrames,
            `${rate}x start=${start} cut=${frame}`,
          );
        }
        assert.equal(joined.length, original.length);
        original.forEach((p, i) => {
          assert.ok(Math.abs(joined[i][0] - p.srcStartFrame) < 1e-7);
          assert.ok(Math.abs(joined[i][1] - p.srcEndFrame) < 1e-7);
        });
        splitChecks++;
      }
    }
  }
  console.log('变速删词后拆分并核对两侧时长及原片区间', splitChecks);
  let checked = 0;
  // 逐帧按原片上的秒数判定，不复用编辑器的时间换算。
  for (const start of [0, 1, 15, 29, 30, 31, 35, 61, 90, 120, 150]) {
    for (const end of [15, 30, 35, 60, 89, 120, 149, 150, 151, 180]) {
      if (end <= start) continue;
      const window = trim(base, start, end);
      for (let mask = 1; mask < 32; mask++) {
        const idxs = [0, 1, 2, 3, 4].filter((i) => mask & (1 << i));
        const h = apply(window, 'deleteWords', { idxs });
        const expected = Array.from({ length: end - start }, (_, k) => start + k).filter(
          (frame) => !idxs.includes(Math.floor(frame / 30)),
        );
        const actual = ranges(items(h)[0]).flatMap(([a, b]) => Array.from({ length: b - a }, (_, k) => a + k));
        assert.deepEqual(actual, expected, `start=${start} end=${end} mask=${mask}`);
        assert.deepEqual(ranges(items(apply(h, 'clearEdits', {}))[0]), [[start, end]]);
        checked++;
      }
    }
  }
  console.log('逐帧核对裁剪、删词、恢复组合', checked);
  for (const nleFormat of ['fcp_xml', 'fcp_xml_resolve']) {
    const xml = exportXml(empty.present.timelines[0], { nleFormat });
    assert.equal(xml.match(/<asset-clip /g)?.length, 1);
    assert.ok(xml.includes('offset="30/30s" duration="150/30s" start="30/30s"'));
  }
  // 每次删掉一个 30 帧的词，遍历剩余 150 帧音频的所有内部切点。
  let roundTrips = 0;
  for (let idx = 0; idx < 5; idx++) {
    const edited = drop(base, idx);
    for (let frame = 1; frame < 150; frame++) {
      const halves = split(edited, frame);
      const restored = apply(halves, 'clearEdits', { id: 'right' });
      const [left, right] = items(restored);
      assert.deepEqual(left, items(halves)[0]);
      assert.deepEqual(right.deletedWordIdx, []);
      const start = frame >= idx * 30 ? frame + 30 : frame;
      assert.deepEqual(ranges(right), [[start, 180]]);
      for (const side of [voice.id, 'right']) {
        for (let other = 0; other < 5; other++) {
          if (idx === other) continue;
          const removed = apply(halves, 'deleteWords', { id: side, idxs: [other] });
          const back = apply(removed, 'toggleWord', { id: side, idx: other });
          assert.deepEqual(items(back).map(ranges), items(halves).map(ranges));
          roundTrips++;
        }
      }
    }
  }
  console.log('拆分后左右两段分别删词并恢复', roundTrips);
  for (const h of [tail, clear, partial, trimmed, restoredRight, secondDrop, identity, drop(identity, 2)]) {
    const xmls = ['fcp_xml_resolve', 'fcp_xml'].map((nleFormat) => exportXml(h.present.timelines[0], { nleFormat }));
    for (const i of items(h)) {
      const parts = render.keptSegments(i.transcript, new Set(i.deletedWordIdx), 30, i.startFrame, {
        ...options(i),
        window: windowFor(i),
      });
      assert.deepEqual(
        parts.map((p) => [p.srcStartFrame, p.srcEndFrame]),
        ranges(i),
      );
      assert.equal(
        parts.reduce((sum, p) => sum + p.durFrames, 0),
        i.durationInFrames,
      );
      for (const xml of xmls)
        for (const p of parts)
          assert.ok(
            xml.includes(`offset="${p.fromFrame}/30s" duration="${p.durFrames}/30s" start="${p.srcStartFrame}/30s"`),
          );
    }
  }
}
verifyBoundaries();
if (process.argv.includes('--stdin')) verify(JSON.parse(readFileSync(0, 'utf8')), [900, 1800], [100, 1500]);
console.log('通过：连续拆分、撤销、字幕、渲染分段、剪裁、变速、局部删词、重排、静音压缩及两种 XML 导出。');
