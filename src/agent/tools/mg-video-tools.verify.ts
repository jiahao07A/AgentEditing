// Contract checks for registration and conversion. Fetch is stubbed.
import assert from 'node:assert';
import { makeDraft, replayActions } from '../../editor/store';
import { docFromTimeline } from '../../persist/projectStore';
import type { AgentContext } from '../context';
import { execMgVideoTool, MG_VIDEO_TOOL_SCHEMAS, MG_VIDEO_TOOL_NAMES } from './mg-video-tools';

const draft = makeDraft(docFromTimeline({
  fps: 30, width: 1920, height: 1080, selectedId: null,
  // motion-graphic pool assets must carry a code string to pass isMediaAsset validation
  assets: [{ id: 'mg_source_1', name: 'Title Card', kind: 'motion-graphic', src: 'tpl:title', durationInFrames: 120, code: 'export default () => null;' }],
  items: [{ id: 'it_1', track: 'V1', startFrame: 0, durationInFrames: 90, name: 'Lower Third', kind: 'motion-graphic', templateId: 'tpl_lower3' }],
}));
const ctx: AgentContext = { commands: draft.commands, getState: draft.getState, getDoc: draft.getDoc, getCreativeMode: () => null, templates: [], audio: [] };

{
  const first = draft.getState().items[0];
  const similar = {
    ...ctx,
    getState: () => ({
      ...draft.getState(),
      items: [{ ...first, id: 'it_1_alt', kind: 'audio' as const }, first],
    }),
  };
  const ambiguous = await execMgVideoTool('convert_motion_graphic_to_video', { itemId: 'it_' }, similar) as { error: string };
  assert.match(ambiguous.error, /ambiguous item/);
  const source = draft.getDoc().assets[0];
  const local = makeDraft({ ...draft.getDoc(), assets: [source, { ...source, id: 'tpl_lower3_alt' }] });
  const withAsset = {
    ...ctx,
    commands: local.commands,
    getDoc: local.getDoc, getState: local.getState,
  };
  const conflict = await execMgVideoTool('register_converted_video', { mgAssetId: 'tpl_lower' }, withAsset) as { error: string };
  assert.match(conflict.error, /ambiguous asset/);
  const exact = await execMgVideoTool('register_converted_video', {
    mgAssetId: 'tpl_lower3', outputUrl: '/media/uploads/exact.webm',
  }, withAsset) as { mgAssetId: string };
  assert.equal(exact.mgAssetId, 'tpl_lower3');
  assert.equal(local.getDoc().assets.at(-1)?.src, '/media/uploads/exact.webm');
}

// ── Schema requires mgAssetId and exposes renderId + outputUrl ─────────────
{
  const first = draft.getState().items[0];
  const voice = { ...first, id: 'audio', kind: 'audio' as const, name: 'Voice', durationInFrames: 900 };
  const mixed = {
    ...ctx, getState: () => ({ ...draft.getState(), items: [voice, { ...first, id: 'audio-alt' }] }),
  };
  const before = structuredClone(draft.getDoc().assets);
  for (const args of [
    { mgAssetId: 'audio', outputUrl: '/media/uploads/test.webm' },
    { mgAssetId: 'mg_source_1', outputUrl: '/media/uploads/voice%2eMP3?download=1' },
    { mgAssetId: 'mg_source_1', outputUrl: '/media/uploads/test.png' },
    { mgAssetId: 'mg_source_1', outputUrl: '/media/uploads/test.svg' },
    { mgAssetId: 'mg_source_1', outputUrl: '/media/uploads/test.GIF#preview' },
  ]) {
    const result = await execMgVideoTool('register_converted_video', args, mixed) as { error: string };
    assert.ok(result.error);
    assert.deepEqual(draft.getDoc().assets, before);
  }
  const opaque = await execMgVideoTool('register_converted_video', {
    mgAssetId: 'mg_source_1', outputUrl: '/media/uploads/render?token=test',
  }, ctx) as { ok: boolean };
  assert.equal(opaque.ok, true);
}
{
  const schema = MG_VIDEO_TOOL_SCHEMAS.find((t) => t.name === 'register_converted_video')!;
  const s = schema.input_schema as { required?: string[]; properties: Record<string, unknown> };
  assert.deepStrictEqual(s.required, ['mgAssetId'], 'required is mgAssetId (NOT outputUrl)');
  assert.ok('renderId' in s.properties, 'schema has renderId (preferred)');
  assert.ok('outputUrl' in s.properties, 'schema has outputUrl (fallback)');
  assert.ok(MG_VIDEO_TOOL_NAMES.has('register_converted_video'));
}

// ── mgAssetId is required: outputUrl alone no longer suffices ──
{
  const r = await execMgVideoTool('register_converted_video', { outputUrl: '/media/uploads/x.mp4' }, ctx) as { error?: string };
  assert.ok(r.error?.includes('mgAssetId'), 'missing mgAssetId errors even with outputUrl');
}

// ── unknown mgAssetId → clear error ──
{
  const r = await execMgVideoTool('register_converted_video', { mgAssetId: 'nope', outputUrl: '/media/uploads/x.mp4' }, ctx) as { error?: string };
  assert.ok(r.error?.includes('nope'), 'unknown mgAssetId errors');
}

// ── neither renderId nor outputUrl → guidance error naming both ──
{
  const r = await execMgVideoTool('register_converted_video', { mgAssetId: 'mg_source_1' }, ctx) as { error?: string };
  assert.ok(r.error?.includes('renderId') && r.error?.includes('outputUrl'), 'asks for renderId (preferred) or outputUrl');
}

// ── outputUrl fallback path: registers a video asset with MG-derived defaults ──
const viaUrl = await execMgVideoTool(
  'register_converted_video',
  { mgAssetId: 'mg_sou', outputUrl: '/media/uploads/render-1.webm' }, // prefix id resolution
  ctx,
) as { ok?: boolean; assetId?: string; videoAssetId?: string; mgAssetId?: string; name?: string; durationInFrames?: number };
assert.strictEqual(viaUrl.ok, true);
assert.strictEqual(viaUrl.mgAssetId, 'mg_source_1', 'mg prefix resolved');
assert.strictEqual(viaUrl.name, 'Title Card (video)', 'name derived from the MG source');
assert.strictEqual(viaUrl.durationInFrames, 120, 'duration defaults to the MG length');
assert.strictEqual(viaUrl.videoAssetId, viaUrl.assetId, 'videoAssetId returned');
const stored = draft.getDoc().assets.find((a) => a.id === viaUrl.assetId);
assert.strictEqual(stored?.kind, 'video');
assert.strictEqual(stored?.src, '/media/uploads/render-1.webm');

// ── deterministic dedupe: re-running with the same output resolves to the SAME asset ──
{
  const again = await execMgVideoTool(
    'register_converted_video',
    { mgAssetId: 'mg_source_1', outputUrl: '/media/uploads/render-1.webm' },
    ctx,
  ) as { ok?: boolean; assetId?: string; deduped?: boolean };
  assert.strictEqual(again.ok, true);
  assert.strictEqual(again.assetId, viaUrl.assetId, 're-run dedupes to the same asset id');
  assert.strictEqual(again.deduped, true);
}

// ── invalid outputUrl scheme rejected ──
{
  const r = await execMgVideoTool('register_converted_video', { mgAssetId: 'mg_source_1', outputUrl: 'ftp://x/y.mp4' }, ctx) as { error?: string };
  assert.ok(r.error, 'non-http(s)/non-same-origin outputUrl rejected');
}

// ── renderId preferred path: completed job → backend-resolved output, no URL passed ──
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (url: RequestInfo | URL) => {
  const id = String(url).split('/').pop()!;
  if (id === 'r-audio') {
    return Response.json({ id, status: 'succeeded', result: { path: '/media/uploads/output.webm', codec: 'mp3' } });
  }
  if (id === 'r-done') {
    return new Response(JSON.stringify({ id, status: 'succeeded', progress: 100, params: {}, result: { path: '/media/uploads/r-done.mp4', name: 'mg.mp4', sizeBytes: 9, codec: 'h264' } }), { status: 200 });
  }
  if (id === 'r-running') {
    return new Response(JSON.stringify({ id, status: 'running', progress: 30, params: {} }), { status: 200 });
  }
  return new Response(JSON.stringify({ error: 'render job not found' }), { status: 404 });
}) as typeof fetch;

const beforeAudio = structuredClone(draft.getDoc().assets);
const audioResult = await execMgVideoTool('register_converted_video', {
  mgAssetId: 'mg_source_1', renderId: 'r-audio',
}, ctx) as { error: string };
assert.ok(audioResult.error);
assert.deepEqual(draft.getDoc().assets, beforeAudio);

const viaRender = await execMgVideoTool(
  'register_converted_video',
  { mgAssetId: 'tpl_lower3', renderId: 'r-done' }, // item templateId resolution
  ctx,
) as { ok?: boolean; assetId?: string; mgAssetId?: string; name?: string; durationInFrames?: number };
assert.strictEqual(viaRender.ok, true, 'renderId path registers without outputUrl');
assert.strictEqual(viaRender.mgAssetId, 'tpl_lower3', 'mg resolved via placed clip templateId');
assert.strictEqual(viaRender.name, 'Lower Third (video)');
assert.strictEqual(viaRender.durationInFrames, 90, 'duration from the placed MG clip');
assert.strictEqual(draft.getDoc().assets.find((a) => a.id === viaRender.assetId)?.src, '/media/uploads/r-done.mp4', 'src resolved from the render job record');

// renderId not complete yet → error pointing back at track_export (nothing registered)
{
  const before = draft.getDoc().assets.length;
  const r = await execMgVideoTool('register_converted_video', { mgAssetId: 'mg_source_1', renderId: 'r-running' }, ctx) as { error?: string };
  assert.ok(r.error?.includes('track_export'), 'incomplete render points at track_export');
  assert.strictEqual(draft.getDoc().assets.length, before, 'no asset registered on incomplete render');
}

// unknown renderId → clean error from the job store
{
  const r = await execMgVideoTool('register_converted_video', { mgAssetId: 'mg_source_1', renderId: 'r-ghost' }, ctx) as { error?: string };
  assert.ok(r.error, 'unknown renderId errors cleanly');
}

globalThis.fetch = originalFetch;

// A render lookup is asynchronous even though registration itself is local.
for (const scenario of ['cancel', 'project', 'timeline', 'unmounted', 'source', 'rejected'] as const) {
  const local = makeDraft(draft.getDoc());
  const controller = new AbortController();
  let projectId = 'initial';
  let mounted = true;
  let signal: AbortSignal | null | undefined;
  globalThis.fetch = async (_, init) => {
    signal = init?.signal;
    if (scenario === 'cancel') controller.abort();
    if (scenario === 'project') projectId = 'other';
    if (scenario === 'timeline') local.commands.duplicateTimeline(local.getDoc().activeTimelineId);
    if (scenario === 'unmounted') mounted = false;
    if (scenario === 'source') local.commands.removeItem('it_1');
    return Response.json({ id: 'lookup', progress: 100, status: 'succeeded', result: { path: '/lookup.mp4' } });
  };
  try {
    const result = await execMgVideoTool('register_converted_video', {
      mgAssetId: 'tpl_lower3', renderId: 'lookup',
    }, {
      ...ctx, getState: local.getState, getDoc: local.getDoc, getProjectId: () => projectId,
      commands: { ...local.commands, isMounted: () => mounted,
        ...(scenario === 'rejected' ? { addAsset: () => undefined } : {}) },
      externalRun: { id: 'test', signal: controller.signal },
    }) as { error?: string };
    assert.ok(result.error, scenario);
    if (scenario === 'cancel') assert.equal(signal?.aborted, true);
    assert.ok(!local.getDoc().assets.some(asset => asset.src === '/lookup.mp4'), scenario);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// The same item ID is legal on duplicate timelines, but an in-flight
// render must never replace that copy or register a cancelled bake.
for (const scenario of [
  'switch', 'cancel', 'already-cancelled', 'alpha-cancel', 'transcode-cancel',
  'edit', 'lock', 'already-locked', 'project', 'closed', 'rejected-write',
  'success', 'alpha-success', 'fallback', 'pool-only',
] as const) {
  const engine = makeDraft(docFromTimeline({
    fps: 30, width: 1920, height: 1080, selectedId: null,
    trackOrder: ['V1'],
    tracks: { V1: { kind: 'video' } },
    items: [{ ...draft.getState().items[0] }],
  }));
  const track = engine.getState().items[0].track;
  if (scenario === 'already-locked') engine.commands.toggleTrackFlag(track, 'locked');
  engine.takeActions();
  const baseline = engine.getDoc();
  const controller = new AbortController();
  if (scenario === 'already-cancelled') controller.abort();
  let projectId = 'first';
  let mounted = true;
  const before = engine.getDoc().activeTimelineId;
  let copy: string | undefined;
  const requests: Array<{ path: string; codec?: string; signal?: AbortSignal | null }> = [];
  globalThis.fetch = async (url, opts) => {
    const path = String(url);
    const codec = JSON.parse(String(opts?.body)).codec as string | undefined;
    requests.push({ path, codec, signal: opts?.signal });
    if (scenario === 'switch') copy = engine.commands.duplicateTimeline(before);
    if (scenario === 'cancel' || scenario === 'alpha-cancel') controller.abort();
    if (scenario === 'transcode-cancel' && path === '/e2b/transcode-alpha') controller.abort();
    if (scenario === 'edit') engine.commands.setItemVolume('it_1', 0.5);
    if (scenario === 'lock') engine.commands.toggleTrackFlag(track, 'locked');
    if (scenario === 'project') projectId = 'second';
    if (scenario === 'closed') mounted = false;
    if (scenario === 'alpha-cancel' || (scenario === 'fallback' && path === '/e2b/transcode-alpha')) {
      return Response.json({ error: 'transcode unavailable' }, { status: 500 });
    }
    return Response.json({ path: path === '/e2b/transcode-alpha'
      ? '/media/uploads/bake.webm' : '/media/uploads/bake.mp4' });
  };
  try {
    const result = await execMgVideoTool('convert_motion_graphic_to_video', {
      itemId: 'it_1', replace: scenario !== 'pool-only',
      opaque: !['alpha-cancel', 'transcode-cancel', 'alpha-success', 'fallback'].includes(scenario),
    }, {
      ...ctx, commands: {
        ...engine.commands,
        isMounted: () => mounted,
        ...(scenario === 'rejected-write' ? { batch: () => undefined } : {}),
      },
      getDoc: engine.getDoc, getState: engine.getState,
      getProjectId: () => projectId, externalRun: { id: 'run', signal: controller.signal },
    }) as { ok?: boolean; error?: string; replaced?: boolean; transparent?: boolean };
    if (scenario === 'success' || scenario === 'alpha-success' || scenario === 'fallback') {
      assert.equal(result.ok, true, scenario);
      assert.equal(result.replaced, true, scenario);
      assert.equal(result.transparent, scenario === 'alpha-success');
      assert.equal(engine.getDoc().assets.length, 1, scenario);
      assert.equal(engine.getState().items[0].kind, 'video', scenario);
      const actions = engine.takeActions();
      assert.equal(actions.length, 1, 'the bake and replacement are one undo step');
      assert.equal(actions[0]?.type, 'batch');
      assert.deepEqual(replayActions(baseline, actions), engine.getDoc());
    } else if (scenario === 'pool-only') {
      assert.equal(result.ok, true);
      assert.equal(result.replaced, false);
      assert.equal(engine.getDoc().assets.length, 1);
      assert.equal(engine.getState().items[0].kind, 'motion-graphic');
    } else {
      assert.ok(result.error, scenario);
      assert.equal(engine.getDoc().assets.length, 0, scenario);
      assert.equal(engine.getState().items[0].kind, 'motion-graphic', scenario);
      if (scenario === 'edit') assert.equal(engine.getState().items[0].volume, 0.5);
      if (scenario === 'lock') assert.equal(engine.getState().tracks?.[track]?.locked, true);
      if (copy) assert.equal(engine.getDoc().timelines.find(t => t.id === before)?.items[0].kind, 'motion-graphic');
    }
    const expected = scenario === 'already-locked' || scenario === 'already-cancelled' ? []
      : scenario === 'fallback' ? ['prores', '/e2b/transcode-alpha', 'h264']
        : scenario === 'transcode-cancel' || scenario === 'alpha-success' ? ['prores', '/e2b/transcode-alpha']
          : scenario === 'alpha-cancel' ? ['prores'] : ['h264'];
    assert.deepEqual(requests.map(request => request.codec ?? request.path), expected, scenario);
    assert.ok(requests.every(request => request.signal), 'every render and transcode request receives the cancellation signal');
  } finally {
    globalThis.fetch = originalFetch;
  }
}
console.log('mg-video-tools.check: ok');
