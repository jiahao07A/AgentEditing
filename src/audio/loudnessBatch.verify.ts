import assert from 'node:assert/strict';
import { CURRENT_PROJECT_VERSION } from '../../shared/project-version';
import { execLoudnessTool } from '../agent/tools/loudness-tools';
import { execBeatTool } from '../agent/tools/beat-tools';
import { execSilenceTool } from '../agent/tools/silence-tools';
import type { AgentContext } from '../agent/context';
import { historyReduce, type History } from '../editor/reduce';
import type { EditorCommands } from '../editor/store';
import { activeEditorState, type ProjectDoc, type TimelineItem } from '../editor/types';
import { analyzeLoudnessBatch } from './loudness';
import { normalizeSelectedLoudness } from './normalizeSelectedLoudness';
import { VAD_MODEL, VAD_MODEL_VERSION } from './vad';
import { saveVadEvidence } from '../persist/vadEvidenceStore';

let active = 0;
let peak = 0;
const calls: string[] = [];
const analyze = async (src: string) => {
  calls.push(src);
  peak = Math.max(peak, ++active);
  await new Promise((resolve) => setTimeout(resolve, 2));
  active -= 1;
  if (src === 'broken') throw new Error('broken');
  return -24;
};
const results = await analyzeLoudnessBatch(['one', 'one', 'two', 'three', 'broken', 'broken'], analyze);
assert.equal(peak, 2);
assert.deepEqual(calls, ['one', 'two', 'three', 'broken']);
assert.equal(results.get('one')?.status, 'fulfilled');
assert.equal(results.get('broken')?.status, 'rejected');
await analyzeLoudnessBatch(['one'], analyze);
assert.equal(calls.filter((src) => src === 'one').length, 2, 'separate operations must not reuse analysis');
assert.equal((await analyzeLoudnessBatch([], analyze)).size, 0);

const audio = (id: string, src: string): TimelineItem => ({
  id, name: id, src, kind: 'audio', track: 'A1', startFrame: 0, durationInFrames: 30,
});
const initial: ProjectDoc = {
  version: CURRENT_PROJECT_VERSION, assets: [], mediaFolders: [], activeTimelineId: 'main',
  timelines: [{ id: 'main', name: 'main', order: 0, width: 1920, height: 1080, fps: 30,
    selectedId: null, items: [audio('first', '/one.wav'), audio('second', '/one.wav')] }],
};
let history: History = { past: [], present: structuredClone(initial), future: [] };
const getDoc = () => history.present;
const getState = () => activeEditorState(getDoc());
const commands = {
  batch: (actions, label, requireAll) => { history = historyReduce(history, { type: 'batch', actions, label, requireAll }); },
  setItemVolume: (id, volume) => { history = historyReduce(history, { type: 'setVolume', id, volume }); },
} as Pick<EditorCommands, 'batch' | 'setItemVolume'>;
const originalFetch = globalThis.fetch;
const originalContext = globalThis.OfflineAudioContext;
let beforeResponse = () => {};
const fetches: string[] = [];
globalThis.fetch = async (input) => {
  fetches.push(String(input));
  beforeResponse();
  return new Response(new Uint8Array([1]), { status: String(input).includes('broken') ? 500 : 200 });
};
globalThis.OfflineAudioContext = class {
  async decodeAudioData() {
    return { numberOfChannels: 1, length: 4, sampleRate: 44100, getChannelData: () => new Float32Array([0.1, -0.1, 0.1, -0.1]) };
  }
} as unknown as typeof OfflineAudioContext;

function reset(items = initial.timelines[0].items) {
  history = { past: [], present: { ...structuredClone(initial), timelines: [{ ...initial.timelines[0], items }] }, future: [] };
  beforeResponse = () => {};
  fetches.length = 0;
}

try {
  await normalizeSelectedLoudness(getState().items, getState, getDoc, commands);
  assert.deepEqual(fetches, ['/one.wav']);
  assert.equal(history.past.length, 1, 'UI normalization remains one atomic undo step');
  assert.equal(getState().items[0].volume, getState().items[1].volume);
  assert.deepEqual(historyReduce(history, { type: 'undo' }).present, initial);

  reset([audio('first', '/one.wav'), audio('second', '/broken.wav')]);
  await assert.rejects(normalizeSelectedLoudness(getState().items, getState, getDoc, commands));
  assert.equal(history.past.length, 0, 'one decode failure leaves all selected gains unchanged');

  reset();
  beforeResponse = () => {
    history = { ...history, present: { ...getDoc(), timelines: [{ ...getDoc().timelines[0],
      items: [audio('first', '/relinked.wav'), getState().items[1]] }] } };
  };
  await assert.rejects(normalizeSelectedLoudness(getState().items, getState, getDoc, commands), /source changed/);
  assert.equal(history.past.length, 0, 'relink cannot apply gain measured from the old source');

  reset();
  beforeResponse = () => { history.present = { ...getDoc(), activeTimelineId: 'other' }; };
  await assert.rejects(normalizeSelectedLoudness(getState().items, getState, getDoc, commands), /source changed/);
  assert.equal(history.past.length, 0, 'switching timelines aborts the entire UI operation');

  reset([audio('first', '/one.wav'), audio('second', '/one.wav'), audio('bad', '/broken.wav'), audio('missing', '')]);
  const ctx: AgentContext = { getDoc, getState, commands: commands as EditorCommands, getCreativeMode: () => null, templates: [], audio: [] };
  const result = await execLoudnessTool('normalize_loudness', {}, ctx) as { normalized: { itemId: string }[]; skipped: { itemId: string }[] };
  assert.deepEqual(result.normalized.map((entry) => entry.itemId), ['first', 'second']);
  assert.deepEqual(result.skipped.map((entry) => entry.itemId), ['bad', 'missing']);
  assert.deepEqual(fetches, ['/one.wav', '/broken.wav']);
  assert.equal(history.past.length, 2, 'Agent retains its original per-item command/undo semantics');
  reset();
  history.present = { ...history.present, timelines: [{ ...history.present.timelines[0]!,
    tracks: { A1: { kind: 'audio', locked: true } } }] };
  const locked = await execLoudnessTool('normalize_loudness', { itemId: 'first' }, ctx) as {
    normalized: unknown[]; skipped: { note: string }[];
  };
  assert.equal(locked.normalized.length, 0);
  assert.match(locked.skipped[0]?.note ?? '', /锁定|locked/);
  assert.equal(history.past.length, 0);

  reset();
  beforeResponse = () => { history.present = { ...history.present, timelines: [{
    ...history.present.timelines[0]!, tracks: { A1: { kind: 'audio', locked: true } },
  }] }; };
  const during = await execLoudnessTool('normalize_loudness', { itemId: 'first' }, ctx) as {
    normalized: unknown[]; skipped: { note: string }[];
  };
  assert.equal(during.normalized.length, 0);
  assert.match(during.skipped[0]?.note ?? '', /锁定|locked/);
  assert.equal(history.past.length, 0);

  const tools = [
    [execLoudnessTool, 'normalize_loudness'], [execBeatTool, 'detect_beats'], [execSilenceTool, 'remove_silence'],
  ] as const;
  const oldStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => '1' } });
  try {
    const selected = { ...audio('quiet', '/memory-quiet.wav'), sourceAssetId: 'quiet-master-a', durationInFrames: 120 };
    const master = { id: selected.sourceAssetId, src: selected.src!, kind: 'audio' as const,
      name: 'Quiet', durationInFrames: 120, sourceRevision: 'fixture-quiet-revision' };
    const otherMaster = { ...master, id: 'quiet-master-b' };
    const saveEvidence = (assetId: string, speech: boolean) => saveVadEvidence({
      assetId, sourceRevision: master.sourceRevision, model: VAD_MODEL, modelVersion: VAD_MODEL_VERSION,
      threshold: 0.5, analyzedAt: Date.now(), confidence: 1,
      speechSpans: speech ? [{ startMs: 0, endMs: 2100, confidence: 1 }] : [],
    });
    await saveEvidence(master.id, true);
    await saveEvidence(otherMaster.id, false);
    const previousDecoder = globalThis.OfflineAudioContext;
    globalThis.OfflineAudioContext = class {
      async decodeAudioData() {
        const samples = new Float32Array(4000).fill(0.001);
        samples.fill(0.1, 3000);
        return { numberOfChannels: 1, length: samples.length, sampleRate: 1000, getChannelData: () => samples };
      }
    } as unknown as typeof OfflineAudioContext;
    try {
      reset([selected]);
      history.present = { ...history.present, assets: [master, otherMaster] };
      const remove = (extra: Record<string, unknown> = {}) => execSilenceTool('remove_silence',
        { itemId: selected.id, padMs: 0, ...extra }, ctx) as Promise<{ edited: unknown[]; skipped?: { note: string }[] }>;
      const before = history.present;
      assert.deepEqual((await remove()).edited, [], 'same URL must not override the selected pool master VAD');
      assert.equal(history.present, before);

      const otherClip = { ...selected, id: 'other-quiet', sourceAssetId: otherMaster.id, startFrame: 120 };
      reset([selected, otherClip]);
      history.present = { ...history.present, assets: [master, otherMaster] };
      const mixed = await remove({ itemId: undefined, dryRun: true }) as unknown as { wouldEdit: { itemId: string }[] };
      assert.deepEqual(mixed.wouldEdit.map(edit => edit.itemId), [otherClip.id], 'mixed batch uses each pool master evidence');

      await saveEvidence(master.id, false);
      const linkedClip = { ...selected, id: 'linked', track: 'A2' };
      reset([selected, linkedClip]);
      history.present = { ...history.present, assets: [master], timelines: [{
        ...history.present.timelines[0]!, tracks: { A1: { kind: 'audio' }, A2: { kind: 'audio', locked: true } },
        linkGroups: [{ id: 'group', mode: 'linked', itemIds: [selected.id, linkedClip.id], anchorItemId: selected.id }],
      }] };
      const locked = history.present;
      assert.deepEqual((await remove()).edited, [], 'a locked linked clip must not leave a split behind');
      assert.equal(history.present, locked);

      const follower = { ...selected, id: 'follower', startFrame: 120 };
      reset([selected, follower, { ...linkedClip, startFrame: 120 }]);
      history.present = { ...history.present, assets: [master], timelines: [{
        ...history.present.timelines[0]!, tracks: { A1: { kind: 'audio' }, A2: { kind: 'audio', locked: true } },
        linkGroups: [{ id: 'group', mode: 'sync-lock', itemIds: [follower.id, linkedClip.id], anchorItemId: follower.id }],
      }] };
      const beforeRipple = history.present;
      assert.deepEqual((await remove()).edited, [], 'the draft rejects a ripple blocked by an indirect locked companion');
      assert.equal(history.present, beforeRipple);

      reset([selected]);
      history.present = { ...history.present, assets: [master] };
      assert.equal((await remove()).edited.length, 1);
      assert.equal(getState().items[0]?.durationInFrames, 30);
      assert.equal(history.past.length, 1);
    } finally {
      globalThis.OfflineAudioContext = previousDecoder;
    }

    for (const [run, name] of tools) {
      reset([audio('clip_12', '/other.wav'), audio('clip_1', '/exact.wav')]);
      await run(name, { itemId: 'clip_1', dryRun: true }, ctx);
      assert.equal(fetches[0], '/exact.wav', name);

      reset([audio('clip_12', '/other.wav'), { ...audio('clip_1', '/wrong.png'), kind: 'image' }]);
      for (const itemId of ['clip_1', 'clip_', '', '  ', null]) {
        const result = await run(name, { itemId, dryRun: true, markers: 'beats' }, ctx) as { error?: string };
        assert.ok(result.error, name + ' must reject ' + JSON.stringify(itemId));
        assert.deepEqual(fetches, []);
        assert.equal(history.past.length, 0);
      }
    }
    for (const [run, name] of tools) {
      reset([audio('clip_1', '/exact.wav')]);
      const abort = new AbortController();
      beforeResponse = () => abort.abort();
      const cancelled = await run(name, { itemId: 'clip_1', markers: 'beats' }, {
        ...ctx, externalRun: { id: 'cancelled', signal: abort.signal },
      }) as { error?: string; status?: string };
      assert.equal(cancelled.status, 'cancelled', name);
      assert.equal(history.past.length, 0);
    }
    for (const [run, name] of tools.slice(1)) {
      reset([audio('clip_1', '/exact.wav')]);
      beforeResponse = () => { history.present = { ...history.present, activeTimelineId: 'other' }; };
      const stale = await run(name, { itemId: 'clip_1', markers: 'beats' }, ctx) as { error?: string };
      assert.match(stale.error ?? '', /changed|变化/, name);
      assert.equal(history.past.length, 0);
    }
    reset([audio('clip_12', '/other.wav'), audio('clip_1', '/exact.wav')]);
    await execSilenceTool('remove_silence', { dryRun: true }, ctx);
    assert.deepEqual(fetches, ['/other.wav', '/exact.wav'], 'omitted itemId preserves the all-clips operation');

    reset();
    const assets: ProjectDoc['assets'] = [
      { id: 'audio_long', name: 'Long', kind: 'audio', src: '/other.wav', durationInFrames: 30 },
      { id: 'audio', name: 'Exact', kind: 'audio', src: '/exact.wav', durationInFrames: 30 },
    ];
    const assetCtx = { ...ctx, getDoc: () => ({ ...ctx.getDoc(), assets }) };
    await execBeatTool('detect_beats', { assetId: 'audio' }, assetCtx);
    assert.deepEqual(fetches, ['/exact.wav']);
    fetches.length = 0;
    const invalidClip = await execBeatTool('detect_beats', { itemId: '', assetId: 'audio' }, assetCtx) as { error?: string };
    assert.ok(invalidClip.error, 'a supplied invalid clip must not fall back to a pool asset');
    assert.deepEqual(fetches, []);
  } finally {
    if (oldStorage) Object.defineProperty(globalThis, 'localStorage', oldStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }

  reset();
  beforeResponse = () => { history.present = { ...getDoc(), activeTimelineId: 'other' }; };
  const stale = await execLoudnessTool('normalize_loudness', {}, ctx) as { normalized: unknown[]; skipped: unknown[] };
  assert.equal(stale.normalized.length, 0);
  assert.equal(stale.skipped.length, 2);
  assert.equal(history.past.length, 0);
} finally {
  globalThis.fetch = originalFetch;
  globalThis.OfflineAudioContext = originalContext;
}
console.log('loudnessBatch.verify: dedup, concurrency, retries, partial success, atomic undo, and stale sources passed');
