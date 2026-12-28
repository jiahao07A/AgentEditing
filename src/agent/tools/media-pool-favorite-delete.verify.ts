import assert from 'node:assert/strict';
import { makeDraft } from '../../editor/store';
import type { MediaAsset } from '../../editor/types';
import { timelineItemAssetId } from '../../editor/mediaAssetUsage';
import { sourceRevisionForTimelineItem } from '../../editor/mediaSourceRevision';
import { remainingSourceFrames } from '../../editor/sourceLimit';
import { projectReduce } from '../../editor/reduce';
import { runProjectMigrations } from '../../persist/migrations';
import { docFromTimeline } from '../../persist/projectStore';
import type { AgentContext } from '../context';
import { execMediaPoolTool } from './media-pool-tools';
import { execEditAssetTool } from './edit-asset-tools';
import { replaceTimelineItemAsset } from './edit-item-pool-replacement';

const assets: MediaAsset[] = [
  { id: 'asset_a', name: 'a.mp4', kind: 'video', src: '/a.mp4', durationInFrames: 90 },
  { id: 'asset_b', name: 'b.mp4', kind: 'video', src: '/b.mp4', durationInFrames: 60 },
];
const base = docFromTimeline({
  fps: 30, width: 1920, height: 1080, items: [], selectedId: null, assets,
});
const draft = makeDraft(base);
const ctx: AgentContext = {
  commands: draft.commands,
  getState: draft.getState,
  getDoc: draft.getDoc,
  getCreativeMode: () => null,
  templates: [],
  audio: [],
};

assert.deepEqual(
  await execMediaPoolTool('manage_media_pool', { action: 'favorite_assets', assetIds: 'asset_a,asset_b' }, ctx),
  { ok: true, favorite: true, assetIds: ['asset_a', 'asset_b'] },
);
assert.equal(draft.getDoc().assets.every((asset) => asset.favorite === true), true);

assert.deepEqual(
  await execMediaPoolTool('manage_media_pool', { action: 'unfavorite_assets', assetIds: 'asset_a' }, ctx),
  { ok: true, favorite: false, assetIds: ['asset_a'] },
);
assert.equal(draft.getDoc().assets.find((asset) => asset.id === 'asset_a')?.favorite, false);

// Unreferenced delete is immediate.
assert.deepEqual(
  await execMediaPoolTool('manage_media_pool', { action: 'delete_assets', assetIds: 'asset_b' }, ctx),
  { ok: true, deleted: ['asset_b'], wasReferenced: [] },
);
assert.equal(draft.getDoc().assets.some((asset) => asset.id === 'asset_b'), false);

// Referenced asset needs confirm when a timeline clip shares its src.
const linked: MediaAsset = { id: 'asset_c', name: 'c.mp4', kind: 'video', src: '/c.mp4', durationInFrames: 30, sourceRevision: 'original-revision' };
draft.commands.addAsset(linked);
// Seed a clip that references the asset src (pool delete should not require the clip gone).
const withClip = makeDraft(docFromTimeline({
  fps: 30,
  width: 1920,
  height: 1080,
  selectedId: null,
  assets: [linked],
  items: [{
    id: 'clip_c',
    kind: 'video',
    track: 'V1',
    startFrame: 0,
    durationInFrames: 30,
    name: 'c',
    src: '/c.mp4',
  }],
  trackOrder: ['V1'],
  tracks: { V1: { kind: 'video' } },
}));
const clipCtx: AgentContext = {
  commands: withClip.commands,
  getState: withClip.getState,
  getDoc: withClip.getDoc,
  getCreativeMode: () => null,
  templates: [],
  audio: [],
};
const placedClips = withClip.getDoc().timelines;
const needs = await execMediaPoolTool('manage_media_pool', { action: 'delete_assets', assetIds: 'asset_c' }, clipCtx) as {
  needsConfirm?: boolean;
};
assert.equal(needs.needsConfirm, true, JSON.stringify(needs));
const deleted = await execMediaPoolTool(
  'manage_media_pool',
  { action: 'delete_assets', assetIds: 'asset_c', confirm: true },
  clipCtx,
) as { ok?: boolean; deleted?: string[] };
assert.equal(deleted.ok, true);
assert.deepEqual(deleted.deleted, ['asset_c']);
assert.equal(withClip.getDoc().assets.some((asset) => asset.id === 'asset_c'), false);
const pinnedClips = placedClips.map(timeline => ({
  ...timeline,
  items: timeline.items.map(item => ({ ...item, sourceAssetId: linked.id, sourceRevision: linked.sourceRevision })),
}));
assert.deepEqual(withClip.getDoc().timelines, pinnedClips, 'confirmed agent deletion preserves placed clips and their original pool identity');

for (const tool of ['manage_media_pool', 'edit_asset']) {
  const longer = { ...linked, id: 'asset_c_2', src: '/other.mp4' };
  const master = { ...linked, name: 'shared.mp4' };
  const source = { ...placedClips[0]!.items[0]!, sourceAssetId: master.id };
  const hidden = { ...placedClips[0]!, id: 'hidden', hidden: true, items: [source] };
  const project = { ...base, assets: [longer, master], timelines: [...base.timelines, hidden] };
  const engine = makeDraft(project);
  const context = { ...ctx, ...engine };
  const remove = (query: string, confirm = false) => tool === 'edit_asset'
    ? execEditAssetTool(tool, { action: 'delete', assetId: query, confirm }, context)
    : execMediaPoolTool(tool, { action: 'delete_assets', assetIds: query, confirm }, context);
  assert.match((await remove('asset_', true) as { error: string }).error, /ambiguous/);
  assert.equal(engine.getDoc(), project);
  assert.equal((await remove(master.id) as { needsConfirm: boolean }).needsConfirm, true, 'check inactive timelines too');
  assert.equal(engine.getDoc(), project);
  assert.equal((await remove(master.id, true) as { ok: boolean }).ok, true);
  assert.deepEqual(engine.getDoc().assets, [longer]);
  assert.deepEqual(engine.getDoc().timelines, [...base.timelines, {
    ...hidden, items: [{ ...source, sourceRevision: master.sourceRevision }],
  }]);
}

for (const tool of ['manage_media_pool', 'edit_asset']) {
  const masterA = { ...linked, name: 'alias-a.mp4', sourceRevision: 'revision-a' };
  const masterB = { ...masterA, id: 'alias-b', name: 'alias-b.mp4', sourceRevision: 'revision-b' };
  const ambiguous = { ...placedClips[0]!.items[0]!, name: 'hand-edited name' };
  const knownA = { ...ambiguous, id: 'known-a', name: masterA.name };
  const knownB = { ...ambiguous, id: 'known-b', name: masterB.name };
  const timeline = { ...placedClips[0]!, items: [ambiguous], tracks: { [ambiguous.track]: { kind: 'video' as const, locked: true } } };
  const inactive = {
    ...timeline,
    id: 'inactive',
    items: [{ ...ambiguous, id: 'ambiguous-inactive' }],
    multicamGroups: [{
      id: 'group', referenceAngleId: 'angle-a', masterAngleId: 'angle-a', syncMethod: 'audio' as const,
      evidence: [], angles: [
        { id: 'angle-a', itemId: ambiguous.id, source: ambiguous, label: 'Angle A', offsetFrames: 0, confidence: 1 },
        { id: 'angle-b', itemId: knownB.id, source: knownB, label: 'Angle B', offsetFrames: 0, confidence: 1 },
      ],
    }],
  };
  const named = { ...timeline, id: 'named', items: [knownA, { ...knownB, startFrame: 30 }] };
  const engine = makeDraft({ ...base, assets: [masterA, masterB], timelines: [timeline, inactive, named], activeTimelineId: timeline.id });
  const context = { ...ctx, ...engine };
  assert.equal(timelineItemAssetId(ambiguous, engine.getDoc().assets), undefined);
  const result = tool === 'edit_asset'
    ? await execEditAssetTool(tool, { action: 'delete', assetId: masterA.id, confirm: true }, context)
    : await execMediaPoolTool(tool, { action: 'delete_assets', assetIds: masterA.id, confirm: true }, context);
  assert.equal((result as { ok?: boolean }).ok, true);
  const detached = engine.getDoc();
  assert.equal(timelineItemAssetId(detached.timelines[0]!.items[0]!, detached.assets), undefined, `${tool}: ambiguous old clip cannot be rebound to B`);
  assert.equal(timelineItemAssetId(detached.timelines[1]!.multicamGroups![0]!.angles[0]!.source, detached.assets), undefined);
  const reopened = runProjectMigrations(JSON.parse(JSON.stringify(detached)))?.doc;
  assert.ok(reopened, 'detached project must reopen');
  const reopenedItem = reopened.timelines[0]!.items[0]!;
  assert.equal(reopenedItem.sourceRevision, undefined, 'migration must not assign the remaining alias revision');
  assert.notEqual(sourceRevisionForTimelineItem(reopenedItem, reopened.assets), masterB.sourceRevision);
  assert.equal(remainingSourceFrames(reopenedItem, 0, reopened.assets), null, 'detached clip cannot infer the remaining alias duration');
  const replacementDoc = replaceTimelineItemAsset(reopened, timeline.id, ambiguous.id, masterB, { durationInFrames: 30, srcInFrame: 0 });
  assert.equal(timelineItemAssetId(replacementDoc.timelines[0]!.items[0]!, replacementDoc.assets), masterB.id, 'an explicit pool replacement can establish a new association');
  assert.equal(replacementDoc.timelines[0]!.items[0]!.sourceAssetDetached, undefined);
  const relinked = projectReduce(reopened, { type: 'pool.relinkAsset', id: masterB.id, src: '/replacement.mp4' });
  assert.equal(relinked.timelines[0]!.items[0]!.src, masterA.src);
  assert.equal(relinked.timelines[1]!.items[0]!.src, masterA.src);
  assert.equal(relinked.timelines[1]!.multicamGroups![0]!.angles[0]!.source.src, masterA.src);
  assert.equal(relinked.timelines[1]!.multicamGroups![0]!.angles[1]!.source.src, '/replacement.mp4');
  assert.deepEqual(relinked.timelines[2]!.items.map(item => item.src), [masterA.src, '/replacement.mp4']);
  const deleted = projectReduce(reopened, { type: 'pool.removeAsset', id: masterB.id });
  assert.equal(deleted.timelines[0]!.items.length, 1, 'manual deletion of B must not remove the ambiguous locked clip');

  const unique = makeDraft({ ...base, assets: [masterA], timelines: [timeline], activeTimelineId: timeline.id });
  const uniqueContext = { ...ctx, ...unique };
  const uniqueResult = tool === 'edit_asset'
    ? await execEditAssetTool(tool, { action: 'delete', assetId: masterA.id, confirm: true }, uniqueContext)
    : await execMediaPoolTool(tool, { action: 'delete_assets', assetIds: masterA.id, confirm: true }, uniqueContext);
  assert.equal((uniqueResult as { ok?: boolean }).ok, true);
  unique.commands.addAsset(masterB);
  const reimported = runProjectMigrations(JSON.parse(JSON.stringify(unique.getDoc())))?.doc;
  assert.ok(reimported, 'reimported project must reopen');
  const uniqueItem = reimported.timelines[0]!.items[0]!;
  assert.equal(uniqueItem.sourceAssetId, masterA.id, 'unique legacy clip retains the removed master ID on reimport');
  assert.equal(uniqueItem.sourceRevision, masterA.sourceRevision, 'reimport must retain the old master revision');
  assert.equal(timelineItemAssetId(uniqueItem, reimported.assets), undefined);
  assert.equal(projectReduce(reimported, { type: 'pool.relinkAsset', id: masterB.id, src: '/replacement.mp4' }).timelines[0]!.items[0]!.src, masterA.src);
}

const multi = makeDraft({ ...base, assets: [linked, ...assets], mediaFolders: [
  { id: 'folder_long', name: 'Long' }, { id: 'folder', name: 'Short' },
], timelines: placedClips, activeTimelineId: placedClips[0]!.id });
const pool = (args: Record<string, unknown>) => execMediaPoolTool('manage_media_pool', args, { ...ctx, ...multi });
assert.match((await pool({ action: 'delete_empty_folder', folderPath: 'fol' }) as { error: string }).error, /ambiguous/);
assert.deepEqual(await pool({ action: 'delete_empty_folder', folderPath: 'folder' }), { ok: true, deleted: 'Master/Short' });
const beforeBatch = multi.getDoc();
assert.match((await pool({ action: 'delete_assets', assetIds: 'asset_b,asset_', confirm: true }) as { error: string }).error, /ambiguous/);
assert.equal(multi.getDoc(), beforeBatch);
const batch = await pool({ action: 'delete_assets', assetIds: 'asset_c,asset_a,c.mp4', confirm: true }) as { deleted: string[] };
assert.deepEqual(batch.deleted, [linked.id, assets[0]!.id]);
assert.deepEqual(multi.getDoc().timelines, pinnedClips, 'batch removal preserves placed clips');
assert.deepEqual(multi.getDoc().assets.map(asset => asset.id), [assets[1]!.id]);

console.log('media-pool-favorite-delete.verify: ok');
