import assert from 'node:assert/strict';
import { makeDraft } from '../../editor/store';
import type { MediaAsset, TimelineItem } from '../../editor/types';
import { docFromTimeline } from '../../persist/projectStore';
import type { AgentContext } from '../context';
import { execMediaPoolTool } from './media-pool-tools';

const asset: MediaAsset = {
  id: 'asset_offline',
  name: 'talk.mp4',
  kind: 'video',
  src: '/media/uploads/missing.mp4',
  durationInFrames: 90,
  sourceRevision: 'source-old',
  transcript: [{ text: 'hi', start: 0, end: 200, speaker: 'A' }],
};

const clip: TimelineItem = {
  id: 'clip_offline',
  kind: 'video',
  track: 'V1',
  startFrame: 0,
  durationInFrames: 90,
  name: 'talk',
  src: asset.src,
  sourceAssetId: asset.id,
  sourceRevision: asset.sourceRevision,
  transcript: asset.transcript,
};

const draft = makeDraft(docFromTimeline({
  fps: 30,
  width: 1920,
  height: 1080,
  selectedId: null,
  assets: [asset],
  items: [clip],
  trackOrder: ['V1'],
  tracks: { V1: { kind: 'video' } },
}));

const ctx: AgentContext = {
  commands: draft.commands,
  getState: draft.getState,
  getDoc: draft.getDoc,
  getCreativeMode: () => null,
  templates: [],
  audio: [],
};

const bad = await execMediaPoolTool(
  'manage_media_pool',
  { action: 'relink_asset', assetIds: 'asset_offline' },
  ctx,
) as { error?: string };
assert.match(bad.error ?? '', /requires src/);

{
  const restricted = {
    ...asset, sharedSource: {
      id: 'shared', stamp: 'stamp', selection: {
        id: 'selection', source: 'shared', name: 'Source', tags: '', purpose: '',
        origin: 'local', author: 'Author', license: 'Local use', checked: '2025-01-01',
        allowed: true, portable: false, inSec: 0, outSec: 3, head: 0, tail: 0,
      },
    },
  };
  const guarded = makeDraft({ ...draft.getDoc(), assets: [restricted] });
  const before = guarded.getDoc();
  const attempted = await execMediaPoolTool(
    'manage_media_pool',
    { action: 'relink_asset', assetIds: asset.id, src: asset.src, name: 'renamed' },
    { ...ctx, ...guarded },
  ) as { error?: string };
  assert.match(attempted.error ?? '', /relink rejected/);
  assert.equal(guarded.getDoc(), before);
  assert.equal(guarded.takeActions().length, 0);
}

const result = await execMediaPoolTool(
  'manage_media_pool',
  {
    action: 'relink_asset',
    assetIds: 'asset_off',
    src: '/media/uploads/talk-restored.mp4',
    name: 'talk-restored.mp4',
    durationInFrames: 120,
    width: 1280,
    height: 720,
    sourceFilename: 'talk-restored.mp4',
  },
  ctx,
) as {
  ok?: boolean;
  assetId?: string;
  priorSrc?: string;
  src?: string;
  transcriptStale?: boolean;
  clipsLinked?: number;
};

assert.equal(result.ok, true, JSON.stringify(result));
assert.equal(result.assetId, 'asset_offline');
assert.equal(result.priorSrc, '/media/uploads/missing.mp4');
assert.equal(result.src, '/media/uploads/talk-restored.mp4');
assert.equal(result.clipsLinked, 1);
assert.equal(result.transcriptStale, true);

const nextAsset = draft.getDoc().assets.find((row) => row.id === 'asset_offline')!;
assert.equal(nextAsset.src, '/media/uploads/talk-restored.mp4');
assert.equal(nextAsset.name, 'talk-restored.mp4');
assert.equal(nextAsset.durationInFrames, 120);
assert.equal(nextAsset.width, 1280);
assert.equal(nextAsset.height, 720);
assert.equal(nextAsset.sourceFilename, 'talk-restored.mp4');
assert.ok(nextAsset.sourceRevision && nextAsset.sourceRevision !== 'source-old');
assert.equal(nextAsset.transcriptStale, true);
assert.equal(nextAsset.transcript?.[0]?.text, 'hi');

const nextClip = draft.getState().items.find((item) => item.id === 'clip_offline')!;
assert.equal(nextClip.src, '/media/uploads/talk-restored.mp4');
assert.equal(nextClip.sourceAssetId, 'asset_offline');
assert.equal(nextClip.transcriptStale, true);
assert.equal(nextClip.durationInFrames, 90, 'relink preserves the authored timeline slot');

const mg: MediaAsset = {
  id: 'asset_mg',
  name: 'title',
  kind: 'motion-graphic',
  src: '',
  durationInFrames: 60,
  code: 'export default function Title(){return null}',
};
draft.commands.addAsset(mg);
const mgReject = await execMediaPoolTool(
  'manage_media_pool',
  { action: 'relink_asset', assetIds: 'asset_mg', src: '/media/uploads/x.mp4' },
  ctx,
) as { error?: string };
assert.match(mgReject.error ?? '', /motion graphics/i);

const rejected = await execMediaPoolTool('manage_media_pool', {
  action: 'relink_asset', assetIds: 'asset_offline', src: '/media/uploads/too-short.mp4',
}, {
  ...ctx, commands: { ...ctx.commands, relinkMediaAsset: () => ({ ok: false, changed: false, reason: 'no-document-change' }) },
}) as { error?: string; ok?: boolean };
assert.match(rejected.error ?? '', /not changed/);
assert.notEqual(rejected.ok, true);

{
  const project = docFromTimeline({
    fps: 30, width: 1920, height: 1080, selectedId: null, assets: [asset], items: [],
    trackOrder: ['V1'], tracks: { V1: { kind: 'video' } },
  });
  const hidden = {
    ...project.timelines[0]!, id: 'hidden', hidden: true, order: 1,
    tracks: { V1: { kind: 'video' as const, locked: true } },
  };
  const group = {
    id: 'group', referenceAngleId: 'angle-a', masterAngleId: 'angle-a', syncMethod: 'audio' as const,
    evidence: [], angles: [
      { id: 'angle-a', itemId: clip.id, source: clip, label: 'A', offsetFrames: 0, confidence: 1 },
      { id: 'angle-b', itemId: 'other', source: { ...clip, id: 'other', src: '/other.mp4', sourceAssetId: 'other' }, label: 'B', offsetFrames: 0, confidence: 1 },
    ],
  };
  const request = { action: 'relink_asset', assetIds: asset.id, src: '/media/uploads/new.mp4' };
  for (const other of [
    { ...hidden, items: [clip] },
    { ...hidden, items: [{ ...clip, sourceAssetId: undefined }] },
    { ...hidden, multicamGroups: [group] },
  ]) {
    const engine = makeDraft({ ...project, timelines: [...project.timelines, other] });
    const before = engine.getDoc();
    const outcome = await execMediaPoolTool('manage_media_pool', request, { ...ctx, ...engine }) as { error?: string };
    assert.match(outcome.error ?? '', /locked/);
    assert.equal(engine.getDoc(), before, 'a locked reference rejects the entire operation');
    assert.deepEqual(engine.takeActions(), []);
    assert.equal(engine.commands.relinkMediaAsset(asset.id, { src: request.src }).changed, true, 'manual relink remains available');
  }
  const alias = { ...asset, id: 'alias', name: 'alias' };
  const engine = makeDraft({ ...project, assets: [asset, alias], timelines: [...project.timelines, {
    ...hidden, items: [{ ...clip, sourceAssetId: alias.id }],
  }] });
  const outcome = await execMediaPoolTool('manage_media_pool', request, { ...ctx, ...engine }) as { ok?: boolean };
  assert.equal(outcome.ok, true, 'a different master sharing the URL does not block relink');
  assert.equal(engine.getDoc().timelines[1]!.items[0]!.src, asset.src);
}

console.log('media-pool-relink.verify: ok');
