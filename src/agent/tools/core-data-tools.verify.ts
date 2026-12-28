import assert from 'node:assert/strict';
import { makeDraft } from '../../editor/store';
import { docFromTimeline } from '../../persist/projectStore';
import type { AgentContext } from '../context';
import { execCoreDataTool } from './core-data-tools';

const doc = docFromTimeline({
  fps: 30, width: 1920, height: 1080, selectedId: null,
  trackOrder: ['A1'], tracks: { A1: { kind: 'audio' } },
  items: [{ id: 'audio', track: 'A1', startFrame: 0, durationInFrames: 60, srcInFrame: 7, playbackRate: 2, name: 'audio', kind: 'audio', src: '/media/a.mp3', sourceAssetId: 'asset-a', volume: 0.7, fadeInFrames: 2, fadeOutFrames: 5, keyframes: { volume: [{ frame: 0, value: 1, easing: 'easeOut' }] } }],
});
doc.assets.push({ id: 'asset-a', name: 'audio', kind: 'audio', src: '/media/a.mp3', durationInFrames: 200 });
const draft = makeDraft(doc);
const ctx = { commands: draft.commands, getState: draft.getState, getDoc: draft.getDoc, getCreativeMode: () => null, templates: [], audio: [] } as AgentContext;
const result = execCoreDataTool('read_timeline', {}, ctx) as { items: Array<Record<string, unknown>> };
assert.deepEqual(
  {
    src: result.items[0]?.src,
    sourceAssetId: result.items[0]?.sourceAssetId,
    resolvedSourceAssetId: result.items[0]?.resolvedSourceAssetId,
    linkStatus: result.items[0]?.linkStatus,
    keyframes: result.items[0]?.keyframes,
    transform: result.items[0]?.transform,
    filters: result.items[0]?.filters,
    volume: result.items[0]?.volume,
    fadeInFrames: result.items[0]?.fadeInFrames,
    fadeOutFrames: result.items[0]?.fadeOutFrames,
    sourceStartFrame: result.items[0]?.sourceStartFrame,
    sourceDurationInFrames: result.items[0]?.sourceDurationInFrames,
    sourceEndFrameExclusive: result.items[0]?.sourceEndFrameExclusive,
  },
  {
    src: '/media/a.mp3', sourceAssetId: 'asset-a', resolvedSourceAssetId: 'asset-a', linkStatus: 'linked',
    keyframes: { volume: [{ frame: 0, value: 1, easing: 'easeOut' }] }, transform: null, filters: null, volume: 0.7, fadeInFrames: 2, fadeOutFrames: 5,
    sourceStartFrame: 7, sourceDurationInFrames: 120, sourceEndFrameExclusive: 127,
  },
  'read_timeline shares the full media/state projection',
);
const clip = draft.getState().items[0]!;
const clips = makeDraft(docFromTimeline({
  ...draft.getState(),
  items: [{ ...clip, id: 'clip_12' }, { ...clip, id: 'clip_1', startFrame: 60 }],
}));
const edit = (name: string, args: Record<string, unknown>) => execCoreDataTool(name, args, {
  ...ctx, commands: clips.commands, getState: clips.getState, getDoc: clips.getDoc,
});
edit('move_item', { itemId: 'clip_1', startFrame: 120 });
assert.deepEqual(clips.getState().items.map(item => [item.id, item.startFrame]), [['clip_12', 0], ['clip_1', 120]]);
const before = clips.getDoc();
for (const name of ['move_item', 'set_item_timing', 'remove_item', 'split_item', 'duplicate_item', 'update_item_props']) {
  assert.match((edit(name, { itemId: 'clip_', startFrame: 180 }) as { error: string }).error, /ambiguous item/);
  assert.equal(clips.getDoc(), before);
}
assert.deepEqual(edit('remove_item', { itemId: '' }), { error: 'no item ' });
assert.deepEqual(edit('remove_item', {}), { error: 'no item undefined' });
const track = clips.getState().items[0]!.track;
clips.commands.toggleTrackFlag(track, 'locked');
const locked = clips.getDoc();
for (const name of ['clear_timeline', 'move_item', 'set_item_timing', 'remove_item', 'split_item', 'duplicate_item', 'update_item_props']) {
  assert.match((edit(name, { itemId: 'clip_1', startFrame: 180, atFrame: 150 }) as { error: string }).error, /locked/, name);
  assert.equal(clips.getDoc(), locked);
}
clips.commands.toggleTrackFlag(track, 'locked');
const beforeBadCut = clips.getDoc();
assert.ok((edit('split_item', { itemId: 'clip_1', atFrame: 9999 }) as { error: string }).error);
assert.equal(clips.getDoc(), beforeBadCut);
const lockedDest = clips.commands.createTrack('audio');
clips.commands.toggleTrackFlag(lockedDest, 'locked');
assert.match((edit('move_item', { itemId: 'clip_1', track: lockedDest }) as { error: string }).error, /locked/);
edit('set_item_timing', { itemId: 'clip_1', durationInFrames: 30 });
assert.equal(clips.getState().items.find(item => item.id === 'clip_1')?.durationInFrames, 30);
edit('remove_item', { itemId: 'clip_1' });
assert.deepEqual(clips.getState().items.map(item => item.id), ['clip_12']);
edit('remove_item', { itemId: 'clip_' });
assert.equal(clips.getState().items.length, 0);
{
  const first = { id: 'voice', name: 'Voice', track: 'A1', kind: 'audio' as const,
    startFrame: 0, durationInFrames: 120, src: '/voice.wav' };
  const initial = docFromTimeline({ fps: 30, width: 1920, height: 1080, selectedId: null,
    trackOrder: ['A1', 'A2'], tracks: { A1: { kind: 'audio' }, A2: { kind: 'audio', locked: true } },
    items: [first, { ...first, id: 'companion', track: 'A2' }, { ...first, id: 'next', startFrame: 240 }],
    linkGroups: [{ id: 'pair', mode: 'linked', anchorItemId: first.id, itemIds: [first.id, 'companion'] }],
  });
  const local = makeDraft(initial);
  const execute = (name: string, args: Record<string, unknown>) => execCoreDataTool(name,
    { itemId: first.id, ...args }, { ...ctx, ...local }) as { ok?: boolean; error?: string };
  for (const [name, args] of [
    ['remove_item', { ripple: true }],
    ['move_item', { startFrame: 60 }],
    ['set_item_timing', { durationInFrames: 60, ripple: true, fadeInSeconds: 0.3 }],
  ] as const) {
    assert.ok(execute(name, args).error, name);
    assert.equal(local.getDoc(), initial, name);
    assert.deepEqual(local.takeActions(), []);
  }
  local.commands.toggleTrackFlag(local.getState().items[1]!.track, 'locked');
  local.takeActions();
  const unlocked = local.getDoc();
  assert.ok(execute('move_item', { startFrame: 220 }).error, 'collision must not silently snap to another frame');
  assert.ok(execute('set_item_timing', { durationInFrames: 300, fadeInSeconds: 0.3 }).error);
  assert.equal(local.getDoc(), unlocked);
  assert.equal(execute('set_item_timing', { durationInFrames: 60, ripple: true, fadeInSeconds: 0.3 }).ok, true);
  assert.deepEqual(local.getState().items.map(item => [item.startFrame, item.durationInFrames, item.fadeInFrames]),
    [[0, 60, 9], [0, 60, undefined], [180, 120, undefined]]);
  assert.equal(local.takeActions().length, 1);
}
console.log('core-data-tools.verify: shared timeline projection and item selection passed');
