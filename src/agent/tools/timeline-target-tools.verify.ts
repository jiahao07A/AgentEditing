import { CURRENT_PROJECT_VERSION } from '../../../shared/project-version';
import assert from 'node:assert/strict';
import type { AgentContext } from '../context';
import { makeDraft } from '../../editor/store';
import type { ProjectDoc, Timeline } from '../../editor/types';
import { execFramesTool, FRAMES_TOOL_SCHEMAS } from './frames-tool';
import { execMarkersTool, MARKERS_TOOL_SCHEMAS } from './markers-tools';
import { execMgVideoTool, MG_VIDEO_TOOL_SCHEMAS } from './mg-video-tools';
import { resolveTimeline } from './timeline-target';
import { execTimelineTool } from './timeline-tools';

const current: Timeline = {
  id: 'timeline_current',
  name: 'Current',
  order: 0,
  fps: 30,
  width: 1920,
  height: 1080,
  selectedId: null,
  trackOrder: ['track_current'],
  tracks: { track_current: { kind: 'video' } },
  items: [{
    id: 'current_clip', track: 'track_current', startFrame: 0, durationInFrames: 30,
    name: 'Current clip', kind: 'motion-graphic', templateId: 'asset_current',
  }],
  markers: [{ id: 'marker_current', scope: 'project', fromFrame: 3, durationFrames: 0, note: 'current', color: 'blue' }],
};

const target: Timeline = {
  ...current,
  id: 'timeline_target',
  name: 'Target',
  order: 1,
  trackOrder: ['track_target'],
  tracks: { track_target: { kind: 'video' } },
  items: [{
    id: 'target_clip', track: 'track_target', startFrame: 0, durationInFrames: 45,
    name: 'Target clip', kind: 'motion-graphic', templateId: 'asset_target',
  }],
  markers: [{ id: 'marker_target', scope: 'project', fromFrame: 7, durationFrames: 0, note: 'target', color: 'green' }],
};

const doc: ProjectDoc = {
  version: CURRENT_PROJECT_VERSION,
  assets: [],
  mediaFolders: [],
  timelines: [current, target],
  activeTimelineId: current.id,
};
const draft = makeDraft(doc);
const ctx: AgentContext = {
  commands: draft.commands,
  getState: draft.getState,
  getDoc: draft.getDoc,
  getCreativeMode: () => null,
  templates: [],
  audio: [],
};

const currentBefore = structuredClone(draft.getDoc().timelines[0]);
const prefixed = { ...ctx, getDoc: () => ({ ...doc, timelines: [current, target, { ...target, id: 'timeline' }] }) };
assert.equal(resolveTimeline(prefixed, 'timeline').id, 'timeline');
assert.equal(resolveTimeline(prefixed).id, current.id);
assert.throws(() => resolveTimeline(prefixed, 'timeline_'), /ambiguous timeline/);
assert.throws(() => resolveTimeline(prefixed, '  '), /timeline not found/);

{
  const longId = { ...current, id: 'sequence-long', name: 'Shared name' };
  const exactId = { ...target, id: 'sequence', name: 'Shared name' };
  const nameCollision = { ...target, id: 'other', name: 'sequence-l' };
  const revisions = makeDraft({ ...doc, timelines: [longId, exactId, nameCollision], activeTimelineId: longId.id });
  const tools = { ...ctx, commands: revisions.commands, getDoc: revisions.getDoc, getState: revisions.getState };
  const run = (args: Record<string, unknown>) => execTimelineTool('manage_timelines', args, tools);
  await run({ action: 'update', timelineId: exactId.id, width: 1080, height: 1080 });
  assert.equal(revisions.getDoc().timelines.find(t => t.id === exactId.id)?.width, 1080);
  assert.equal(revisions.getDoc().timelines.find(t => t.id === longId.id)?.width, 1920);

  const afterUpdate = revisions.getDoc();
  for (const invalid of [
    { action: 'create', timelines: [{ name: 'Valid' }, { ratio: 'invalid' }] },
    { action: 'create', timelines: [{ name: 'Valid' }, { width: 1080 }] },
    { action: 'update', name: 'Unexpected', ratio: 'invalid' },
    { action: 'update', timelineId: '', name: 'Wrong target' },
  ]) {
    assert.ok((await run(invalid) as { error: string }).error);
    assert.equal(revisions.getDoc(), afterUpdate, 'a failed timeline tool must not leave partial edits');
  }
  for (const query of ['Shared name', 'seq', 'sequence-l']) {
    assert.match((await run({ action: 'switch', timelineId: query }) as { error: string }).error, /ambiguous timeline/);
    assert.equal(revisions.getDoc(), afterUpdate);
  }
  assert.match((await run({ action: 'delete', timelineIds: [exactId.id, 'seq'] }) as { error: string }).error, /ambiguous timeline/);
  assert.equal(revisions.getDoc(), afterUpdate, 'resolve the whole batch before deleting any timeline');
  assert.deepEqual(await run({ action: 'delete', timelineIds: [exactId.id, exactId.id] }), {
    ok: true, deleted: [exactId.name],
  });
  assert.deepEqual(revisions.getDoc().timelines.map(t => t.id), [longId.id, nameCollision.id]);
  assert.equal((await run({ action: 'switch', timelineId: 'oth' }) as { ok: boolean }).ok, true);
  assert.equal((await run({ action: 'switch', timelineId: longId.name }) as { ok: boolean }).ok, true);
  assert.equal(revisions.getDoc().activeTimelineId, longId.id);

  assert.equal((await run({ action: 'insert', timelineId: nameCollision.id }) as { ok: boolean }).ok, true);
  const guardedDelete = await run({ action: 'delete', timelineIds: ['missing', nameCollision.id] }) as {
    ok: boolean; kept: string[]; blocked: { timeline: string }[];
  };
  assert.equal(guardedDelete.ok, false);
  assert.deepEqual(guardedDelete.kept, ['missing', nameCollision.name]);
  assert.equal(guardedDelete.blocked[0]?.timeline, nameCollision.id);
  assert.equal(revisions.getDoc().timelines.length, 2);
}
const targetList = execMarkersTool('manage_markers', { action: 'list', timelineId: 'timeline_tar' }, ctx) as {
  timeline: { id: string };
  markers: { id: string }[];
};
assert.equal(targetList.timeline.id, target.id);
assert.deepEqual(targetList.markers.map((marker) => marker.id), ['marker_target']);

const created = execMarkersTool('manage_markers', {
  action: 'create', timelineId: target.id, fromFrame: 12, note: 'new target marker',
}, ctx) as { created: string[] };
assert.equal(created.created.length, 1);
assert.equal(draft.getDoc().activeTimelineId, current.id);
assert.deepEqual(draft.getDoc().timelines[0], currentBefore);
assert.equal(draft.getDoc().timelines[1]?.markers?.length, 2);

const failedBatch = execMarkersTool('manage_markers', {
  action: 'create',
  timelineId: target.id,
  markers: [{ fromFrame: 20, note: 'would be partial' }, { note: 'missing position' }],
}, ctx) as { error: string };
assert.match(failedBatch.error, /requires fromFrame/);
assert.equal(draft.getDoc().timelines[1]?.markers?.length, 2, 'failed marker batches must not partially apply');

execMarkersTool('manage_markers', {
  action: 'update', timelineId: target.id, markerId: created.created[0], note: 'updated',
}, ctx);
assert.equal(draft.getDoc().timelines[1]?.markers?.find((marker) => marker.id === created.created[0])?.note, 'updated');
execMarkersTool('manage_markers', {
  action: 'delete', timelineId: target.id, markerId: created.created[0],
}, ctx);
assert.equal(draft.getDoc().timelines[1]?.markers?.some((marker) => marker.id === created.created[0]), false);

for (const result of [
  execMarkersTool('manage_markers', { action: 'list', timelineId: 'missing' }, ctx),
  await execFramesTool('view_timeline_frames', { frames: [0], timelineId: 'missing' }, ctx),
  await execMgVideoTool('export_motion_graphic_prores', { itemId: 'target_clip', timelineId: 'missing' }, ctx),
]) {
  assert.match((result as { error: string }).error, /timeline not found: missing/);
}

const originalFetch = globalThis.fetch;
let renderedTimelineId = '';
let exportedItemId = '';
globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body ?? '{}')) as { state?: Timeline; frames?: number[] };
  if (body.frames) {
    renderedTimelineId = body.state?.id ?? '';
    return new Response(JSON.stringify({
      frames: [{ frame: body.frames[0] ?? 0, base64: 'data:image/jpeg;base64,AA==' }],
      renderedBy: 'test',
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  exportedItemId = body.state?.items[0]?.id ?? '';
  return new Response(new Blob(['mov']), { status: 200 });
}) as typeof fetch;

const previousDocument = globalThis.document;
const downloads: string[] = [];
globalThis.document = {
  createElement: () => ({
    href: '',
    download: '',
    click() { downloads.push(this.download); },
    remove() {},
  }),
  body: { appendChild() {} },
} as unknown as Document;

try {
  const similar = {
    ...ctx, getState: () => ({ ...current, items: [...current.items, { ...current.items[0], id: 'current_clip_alt' }] }),
  };
  for (const args of [{ timelineId: 'timeline_' }, { itemIds: ['current_clip', 'cur'] }]) {
    const result = await execMgVideoTool('export_motion_graphic_prores', args, similar) as { error: string };
    assert.match(result.error, /ambiguous/);
    assert.equal(exportedItemId, '', 'reject ambiguous batches before rendering any item');
  }
  const frameResult = await execFramesTool('view_timeline_frames', {
    frames: [10], timelineId: target.id,
  }, ctx) as { frames: number[]; renderedBy: string };
  assert.deepEqual(frameResult.frames, [10]);
  assert.equal(frameResult.renderedBy, 'test');
  assert.equal(renderedTimelineId, target.id);

  const proresResult = await execMgVideoTool('export_motion_graphic_prores', {
    itemId: 'target_clip', timelineId: target.id,
  }, ctx) as { ok: boolean; timeline: { id: string }; exported: string[] };
  assert.equal(proresResult.ok, true);
  assert.equal(proresResult.timeline.id, target.id);
  assert.equal(exportedItemId, 'target_clip');
  assert.deepEqual(downloads, ['Target clip.mov']);
  const batch = await execMgVideoTool('export_motion_graphic_prores', {
    itemIds: ['current_clip', 'current_clip_alt'],
  }, similar) as { renders: { filename: string }[] };
  assert.deepEqual(downloads.slice(1), ['Current clip.mov', 'Current clip (2).mov']);
  assert.deepEqual(batch.renders.map(render => render.filename), downloads.slice(1));
  const hidden = { ...current.items[0], id: 'hidden', templateId: 'hidden_asset', track: 'V2' };
  const mixed = {
    ...ctx, getState: () => ({
      ...current, items: [...current.items, hidden],
      tracks: { ...current.tracks, V2: { hidden: true } },
    }),
  };
  const partial = await execMgVideoTool('export_motion_graphic_prores', {
    itemIds: ['current_clip', 'hidden', 'missing', 'current_clip'],
    assetIds: ['hidden_asset', 'missing_asset'],
  }, mixed) as { exported: string[]; skipped: { id: string; reason: string }[] };
  assert.deepEqual(partial.exported, ['Current clip']);
  assert.deepEqual(partial.skipped, [
    { id: 'hidden', reason: 'hidden_track' }, { id: 'missing', reason: 'not_found' },
    { id: 'hidden_asset', reason: 'hidden_track' }, { id: 'missing_asset', reason: 'not_found' },
  ]);
  const unavailable = await execMgVideoTool('export_motion_graphic_prores', { itemId: 'hidden' }, mixed) as { error: string };
  assert.match(unavailable.error, /hidden/);

  for (const [key, stopAt] of [['signal', 1], ['lifetimeSignal', 2], ['signal', 0]] as const) {
    const stop = new AbortController();
    const count = downloads.length;
    let calls = 0;
    let requestSignal: AbortSignal | null | undefined;
    if (!stopAt) stop.abort();
    globalThis.fetch = async (_url, init) => {
      requestSignal = init?.signal;
      if (++calls === stopAt) stop.abort();
      return new Response(new Blob(['mov']));
    };
    const result = await execMgVideoTool('export_motion_graphic_prores', {
      itemIds: ['current_clip', 'current_clip_alt'],
    }, { ...similar, externalRun: { id: 'test', [key]: stop.signal } }) as {
      ok: boolean; status: string; exported: string[]; renders: unknown[];
    };
    assert.equal(calls, stopAt);
    if (stopAt) assert.equal(requestSignal?.aborted, true);
    assert.equal(result.ok, false);
    assert.equal(result.status, 'cancelled');
    const completed = Math.max(0, stopAt - 1);
    assert.equal(downloads.length - count, completed);
    assert.equal(result.exported.length, completed);
    assert.equal(result.renders.length, completed);
  }
} finally {
  globalThis.fetch = originalFetch;
  globalThis.document = previousDocument;
}

assert.equal(draft.getDoc().activeTimelineId, current.id);
assert.deepEqual(draft.getDoc().timelines[0], currentBefore);

for (const schema of [
  MARKERS_TOOL_SCHEMAS.find((tool) => tool.name === 'manage_markers'),
  FRAMES_TOOL_SCHEMAS.find((tool) => tool.name === 'view_timeline_frames'),
  MG_VIDEO_TOOL_SCHEMAS.find((tool) => tool.name === 'export_motion_graphic_prores'),
]) {
  assert(schema && 'timelineId' in (schema.input_schema.properties ?? {}));
}

console.log('timeline target tools check passed');

