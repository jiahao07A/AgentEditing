import assert from 'node:assert/strict';
import { docFromTimeline } from '../../persist/projectStore';
import { restrictedSources } from '../../persist/portableProject';
import { projectReduce } from '../../editor/reduce';
import { runProjectMigrations } from '../../persist/migrations';
import { effectiveSharedSelection } from '../../editor/mediaAssetUsage';
import type { MediaAsset, TimelineItem } from '../../editor/types';
import {
  replaceTimelineItemAsset,
  validatePoolAssetReplacement,
} from './edit-item-pool-replacement';

const doc = docFromTimeline({
  fps: 30,
  width: 1920,
  height: 1080,
  selectedId: null,
  trackOrder: ['V1'],
  tracks: { V1: { kind: 'video' } },
  items: [{
    id: 'clip',
    track: 'V1',
    startFrame: 45,
    durationInFrames: 90,
    srcInFrame: 12,
    name: 'old',
    kind: 'video',
    src: '/media/old.mp4',
    sourceAssetId: 'old',
    transcript: [{ text: 'old', start: 0, end: 1_000 }],
    transform: { scale: 1.25 },
    filters: { blur: 2 },
    volume: 0.6,
    fadeInFrames: 3,
  }],
});
const replacement = {
  id: 'new',
  name: 'new.mp4',
  kind: 'video',
  src: '/media/new.mp4',
  durationInFrames: 300,
  sourceFilename: 'new.mp4',
} as MediaAsset;
doc.assets.push(replacement);

const plan = validatePoolAssetReplacement(doc.timelines[0]!, doc.assets, {
  type: 'video',
  itemId: 'clip',
  assetId: 'new',
  sourceStartFrame: 30,
  sourceDurationInFrames: 120,
});
assert.equal(plan.ok, true);
assert.equal(plan.plan, 'replacePoolAsset');

for (const kind of ['gif', 'image'] as const) {
  const asset = { ...replacement, kind, id: kind, durationInFrames: 60 };
  const update = { type: 'video', itemId: 'clip', assetId: asset.id };
  for (const window of [
    { sourceStartFrame: 30, sourceDurationInFrames: 15 }, { sourceStartFrame: 0 },
    { srcInFrame: 0 }, { srcInFrame: 10 }, { sourceDurationInFrames: 15 }, { sourceDurationInFrames: 0 },
  ]) {
    const rejected = validatePoolAssetReplacement(doc.timelines[0]!, [asset], { ...update, ...window });
    assert.match(String(rejected.error), /source windows/i, `${kind} ${JSON.stringify(window)}`);
  }
  assert.equal(validatePoolAssetReplacement(doc.timelines[0]!, [asset], update).durationInFrames, 90);
  assert.equal(validatePoolAssetReplacement(doc.timelines[0]!, [asset], { ...update, durationInFrames: 15 }).durationInFrames, 15);
}

const retimed = {
  ...doc.timelines[0]!,
  items: [{ ...doc.timelines[0]!.items[0]!, playbackRate: 1.25, durationInFrames: 15 }],
};
const timedUpdate = { type: 'video', itemId: 'clip', assetId: 'new' };
const boundary = { ...retimed, items: [{ ...retimed.items[0]!, playbackRate: 1.1, durationInFrames: 50 }] };
const exactAsset = { ...replacement, durationInFrames: 55 };
for (const request of [timedUpdate, { ...timedUpdate, sourceDurationInFrames: 55 }]) {
  const exact = validatePoolAssetReplacement(boundary, [exactAsset], request);
  assert.equal(exact.ok, true, String(exact.error));
  assert.equal(exact.sourceDurationInFrames, 55);
  assert.match(String(validatePoolAssetReplacement(boundary, [exactAsset], { ...request, sourceStartFrame: 1 }).error), /exceeds/);
}
assert.match(String(validatePoolAssetReplacement(boundary, [exactAsset], { ...timedUpdate, durationInFrames: 51 }).error), /exceeds/);

const clock = { frameCount: 100, frameRate: { numerator: 30, denominator: 1 }, dropFrame: false };
const oldClip = {
  ...boundary.items[0]!, sourceTimecode: clock, captureClock: clock, sourceSize: 500, sourceModifiedAt: 10,
  speedSpan: 54.6, transcriptGenerationId: 'old-generation', transcriptStale: true,
  agentVoiceBounds: { src: '/media/old.mp4', fps: 30, from: 0, to: 55, at: 0, stop: 50 },
};
const oldDoc = { ...doc, timelines: [{ ...boundary, items: [oldClip] }] };
const swap = (asset: MediaAsset) => replaceTimelineItemAsset(oldDoc, oldDoc.activeTimelineId, 'clip', asset,
  { durationInFrames: 50 }).timelines[0]!.items[0]!;
const plain = swap(exactAsset);
for (const key of ['sourceTimecode', 'captureClock', 'sourceSize', 'sourceModifiedAt', 'speedSpan',
  'agentVoiceBounds', 'transcript', 'transcriptGenerationId', 'transcriptStale'] as const) {
  assert.equal(plain[key], undefined, `old ${key} must not survive replacement`);
}
const fresh = {
  ...exactAsset, sourceTimecode: { ...clock, frameCount: 200 }, captureClock: { ...clock, frameCount: 300 },
  sourceSize: 700, sourceModifiedAt: 20, transcriptGenerationId: 'new-generation',
  transcript: [{ id: 'fresh', text: 'new', start: 0, end: 500 }],
};
const swapped = swap(fresh);
assert.deepEqual(swapped.sourceTimecode, fresh.sourceTimecode);
assert.deepEqual(swapped.captureClock, fresh.captureClock);
assert.equal(swapped.sourceSize, fresh.sourceSize);
assert.equal(swapped.sourceModifiedAt, fresh.sourceModifiedAt);
assert.deepEqual(swapped.transcript, fresh.transcript);
assert.notEqual(swapped.transcript, fresh.transcript);
assert.equal(swapped.transcriptGenerationId, fresh.transcriptGenerationId);
assert.equal(swapped.agentVoiceBounds, undefined);
assert.equal(swapped.speedSpan, undefined);
assert.equal(swapped.playbackRate, 1.1);
const implicit = validatePoolAssetReplacement(retimed, doc.assets, timedUpdate);
assert.equal(implicit.durationInFrames, 15);
assert.equal(implicit.sourceDurationInFrames, 18.75);
assert.equal(validatePoolAssetReplacement(retimed, doc.assets, { ...timedUpdate, durationInFrames: 17 }).sourceDurationInFrames, 21.25);
assert.match(String(validatePoolAssetReplacement(retimed, [{ ...replacement, durationInFrames: 18 }], timedUpdate).error), /exceeds/);

const adjacent = {
  ...doc.timelines[0]!,
  items: [doc.timelines[0]!.items[0]!, { ...doc.timelines[0]!.items[0]!, id: 'neighbor', startFrame: 135 }],
};
const extension = { type: 'video', itemId: 'clip', assetId: 'new', sourceDurationInFrames: 91 };
assert.match(String(validatePoolAssetReplacement(adjacent, doc.assets, extension).error), /overlap/);
const legacy = { ...adjacent, items: [adjacent.items[0]!, { ...adjacent.items[1]!, startFrame: 130 }] };
assert.equal(validatePoolAssetReplacement(legacy, doc.assets, extension).ok, true, 'existing overlap pairs remain loadable');

const next = replaceTimelineItemAsset(doc, doc.activeTimelineId, 'clip', replacement, {
  durationInFrames: Number(plan.durationInFrames),
  srcInFrame: Number(plan.srcInFrame),
});
const item = next.timelines[0]!.items[0] as TimelineItem;
assert.deepEqual(
  {
    id: item.id,
    track: item.track,
    startFrame: item.startFrame,
    durationInFrames: item.durationInFrames,
    srcInFrame: item.srcInFrame,
    sourceAssetId: item.sourceAssetId,
    src: item.src,
  },
  {
    id: 'clip',
    track: doc.timelines[0]!.items[0]!.track,
    startFrame: 45,
    durationInFrames: 120,
    srcInFrame: 30,
    sourceAssetId: 'new',
    src: '/media/new.mp4',
  },
  'replacement changes source identity while preserving the timeline slot',
);
assert.deepEqual(item.transform, { scale: 1.25 });
assert.deepEqual(item.filters, { blur: 2 });
assert.equal(item.volume, 0.6);
assert.equal(item.fadeInFrames, 3);
assert.equal(item.transcript, undefined, 'old source transcript identity is cleared');

const selection = {
  id: 'restricted', source: 'shared-new', name: 'New', tags: '', purpose: '',
  origin: 'local', author: 'Author', license: 'Local use', checked: '2025-01-01',
  allowed: true, portable: false, inSec: 0, outSec: 10, head: 0, tail: 0,
};
const shared = { ...replacement, sourceContentHash: 'a'.repeat(64), sharedSource: { id: selection.source, stamp: 'stamp', selection } };
const ordinary = { ...replacement, id: 'ordinary', src: '/ordinary.mp4' };
const prior = { ...selection, id: 'old', source: 'old', portable: true };
const timeline = { ...doc.timelines[0]!, items: [{ ...doc.timelines[0]!.items[0]!, sharedSelect: prior }] };
const project = { ...doc, assets: [shared, ordinary], timelines: [timeline] };
const replace = (asset: MediaAsset) => replaceTimelineItemAsset(project, timeline.id, 'clip', asset, { durationInFrames: 90 });
const replaced = replace(shared);
assert.deepEqual(replaced.timelines[0]!.items[0]!.sharedSelect, selection);
assert.equal(replace(ordinary).timelines[0]!.items[0]!.sharedSelect, undefined);
const remove = (input: typeof doc) => projectReduce(input, { type: 'pool.removeAsset', id: shared.id, poolOnly: true });
assert.equal(restrictedSources(remove(replace(ordinary))).size, 0);
for (const snapshot of [undefined, prior, selection]) {
  const placed = { ...replaced.timelines[0]!.items[0]!, sharedSelect: snapshot };
  const detached = remove({ ...replaced, timelines: [{ ...timeline, items: [placed] }] });
  const reopened = runProjectMigrations(JSON.parse(JSON.stringify(detached)))!.doc;
  assert.deepEqual(reopened.timelines[0]!.items[0]!.sharedSelect, selection);
  assert.equal(restrictedSources(reopened).has(shared.src), true);
}
const stricter = { ...selection, id: 'custom' };
const loose = { ...shared, sharedSource: { ...shared.sharedSource, selection: { ...selection, portable: true } } };
const kept = remove({ ...replaced, assets: [loose], timelines: [{ ...timeline, items: [{ ...item, sharedSelect: stricter }] }] });
assert.deepEqual(kept.timelines[0]!.items[0]!.sharedSelect, stricter);
assert.deepEqual(effectiveSharedSelection({ ...item, sharedSelect: prior }, shared), selection);
assert.deepEqual(effectiveSharedSelection({ ...item, sharedSelect: stricter }, loose), stricter);

const alias = { ...ordinary, src: shared.src, sourceContentHash: shared.sourceContentHash };
const aliasClip = { ...item, sourceAssetId: alias.id, sharedSelect: undefined };
const aliasRemoval = remove({ ...replaced, assets: [shared, alias], timelines: [{ ...timeline, items: [aliasClip] }] });
assert.equal(aliasRemoval.timelines[0]!.items[0]!.sourceAssetId, alias.id);
assert.equal(restrictedSources(aliasRemoval).has(shared.src), true, 'a same-URL alias must not cause restricted bytes to be included');
assert.equal(restrictedSources(remove({ ...replaced, assets: [shared, alias], timelines: [{ ...timeline, items: [] }] })).has(shared.src), true);
const distinct = { ...alias, sourceContentHash: 'b'.repeat(64) };
const distinctRemoval = remove({ ...replaced, assets: [shared, distinct], timelines: [{ ...timeline, items: [{ ...aliasClip, sourceContentHash: distinct.sourceContentHash }] }] });
assert.equal(restrictedSources(distinctRemoval).has(shared.src), false, 'a shared preview unrelated to the restricted master does not inherit its license');

const incompatible = validatePoolAssetReplacement(doc.timelines[0]!, [{
  id: 'audio', name: 'audio', kind: 'audio', src: '/media/audio.mp3', durationInFrames: 300,
} as MediaAsset], { type: 'video', itemId: 'clip', assetId: 'audio' });
assert.match(String(incompatible.error), /incompatible/);

console.log('edit-item-pool-replacement.verify: all assertions passed');
