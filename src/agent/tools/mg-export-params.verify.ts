import { nleExportState, nleMotionGraphics, standaloneMotionGraphicState } from '../../export/nleExportPlan';
import assert from 'node:assert/strict';
import type { CaptionsData } from '../../captions/types';
import { captionOverlayVisible, captionTrackEntries, type MediaAsset, type Timeline, type TimelineItem, type TimelineState } from '../../editor/types';
import { bakeClipToVideo, renderClipMovBlob } from '../../media/clipExport';
import type { Tpl } from '../../types';
import { fcpxmlExportWarnings, timelineToFcpxml } from '../../export/fcpxml';
import {
  motionGraphicDesignKey,
  motionGraphicRenderFilename,
  motionGraphicRenderKey,
} from '../../export/motionGraphicRefs';
import {
  buildMotionGraphicExportPlan,
  MG_VIDEO_TOOL_SCHEMAS,
  resolveMotionGraphicExportTargets,
  runMotionGraphicExportPlan,
} from './mg-video-tools';
import { GENERATE_TOOL_SCHEMAS } from './generate-tools';

const instance: TimelineItem = {
  id: 'item_title_1',
  track: 'V1',
  startFrame: 24,
  durationInFrames: 90,
  name: 'Edited title',
  kind: 'motion-graphic',
  templateId: 'asset_title',
  code: 'return null',
  props: { subtitle: 'World', title: 'Hello' },
  width: 1920,
  height: 1080,
};

const state: Timeline = {
  id: 'timeline_main',
  name: 'Main',
  order: 0,
  fps: 30,
  width: 1920,
  height: 1080,
  items: [instance],
  trackOrder: ['V1'],
  tracks: { V1: { kind: 'video' } },
  selectedId: null,
};

const asset: MediaAsset = {
  id: 'asset_title',
  name: 'Title asset',
  kind: 'motion-graphic',
  src: '',
  durationInFrames: 75,
  code: 'return null',
  props: { title: 'Default', subtitle: 'Subtitle' },
  width: 1920,
  height: 1080,
};

const template: Tpl = {
  id: 'template_card',
  name: 'Card template',
  category: 'Title',
  width: 1080,
  height: 1080,
  fps: 30,
  durationInFrames: 60,
  props: { body: 'Default card' },
  propSchema: [],
  thumb: null,
  code: 'return null',
};

const ordered = { ...instance, code: "const Demo=({item})=><div>{Object.values(item.props.labels).join('')}</div>",
  props: { labels: { a: '甲', b: '乙' } } };
const reversed = { ...ordered, props: { labels: { b: '乙', a: '甲' } } };
assert.notEqual(motionGraphicDesignKey(ordered, state), motionGraphicDesignKey(reversed, state));
assert.notEqual(motionGraphicRenderKey(ordered, state), motionGraphicRenderKey(reversed, state));
const reorderedProps = { ...instance, props: { title: 'Hello', subtitle: 'World' } };
assert.equal(motionGraphicRenderKey(instance, state), motionGraphicRenderKey(structuredClone(instance), state));
assert.notEqual(
  motionGraphicRenderKey(instance, state),
  motionGraphicRenderKey(reorderedProps, state),
  'template-visible enumeration order is part of the render identity',
);
assert.notEqual(
  motionGraphicRenderKey(instance, state),
  motionGraphicRenderKey({ ...instance, props: { title: 'Changed', subtitle: 'World' } }, state),
  'property changes must produce a new render key',
);
assert.notEqual(
  motionGraphicRenderKey(instance, state),
  motionGraphicRenderKey({ ...instance, durationInFrames: instance.durationInFrames * 2 }, state),
  'duration changes must produce a new render key',
);
assert.equal(
  motionGraphicRenderFilename(motionGraphicRenderKey(instance, state)),
  `mg-${motionGraphicRenderKey(instance, state)}.mov`,
);
assert.equal(
  motionGraphicRenderKey({ ...instance, props: undefined }, state),
  motionGraphicRenderKey({ ...instance, props: undefined }, state),
  'missing property overrides must use a deterministic render identity',
);

const preferred = resolveMotionGraphicExportTargets(
  state,
  { assetId: 'asset_title' },
  [asset],
  [template],
);
assert.equal(preferred.length, 1);
assert.equal(preferred[0].item.id, instance.id);
assert.equal(preferred[0].usesTimelineInstance, true);
assert.equal(preferred[0].assetName, asset.name);

const defaults = resolveMotionGraphicExportTargets(
  state,
  { assetId: 'asset_title', preferTimelineInstance: false },
  [asset],
  [template],
);
assert.equal(defaults.length, 1);
assert.equal(defaults[0].usesTimelineInstance, false);
assert.deepEqual(defaults[0].item.props, asset.props);
assert.equal(defaults[0].item.durationInFrames, asset.durationInFrames);

const templateDefaults = resolveMotionGraphicExportTargets(
  state,
  { assetId: 'template_card', preferTimelineInstance: false },
  [asset],
  [template],
);
assert.equal(templateDefaults[0].item.templateId, template.id);
assert.deepEqual(templateDefaults[0].item.props, template.props);

const exactItem = resolveMotionGraphicExportTargets(
  state,
  { itemId: instance.id, preferTimelineInstance: false },
  [asset],
  [template],
);
assert.equal(exactItem[0].item.id, instance.id, 'itemId always means the edited timeline instance');

const xmlPlan = buildMotionGraphicExportPlan(state, preferred, { filenameMode: 'xml' });
assert.equal(xmlPlan[0].filename, motionGraphicRenderFilename(motionGraphicRenderKey(instance, state)));
const assetPlan = buildMotionGraphicExportPlan(state, preferred, { filenameMode: 'asset', name: 'Custom / title' });
assert.equal(assetPlan[0].filename, 'Custom _ title.mov');

const key = motionGraphicRenderKey(instance, state);
const a = { ...instance, designDurationInFrames: 19122, srcInFrame: 0, durationInFrames: 74 };
const b = { ...a, id: 'other', startFrame: 200, srcInFrame: 4191 };
assert.notEqual(motionGraphicRenderKey(a, state), motionGraphicRenderKey(b, state), 'distinct source windows must not share MOV');
const withHidden = {
  ...state, items: [a, b, { ...a, track: 'V2', name: 'unused', id: 'unused', startFrame: 500 }],
  tracks: { ...state.tracks, V2: { kind: 'video' as const, hidden: true } },
};
assert.equal(motionGraphicDesignKey(a, state), motionGraphicDesignKey(b, state));
assert.notEqual(motionGraphicDesignKey(a, state), motionGraphicDesignKey({ ...a, code: 'changed' }, state));
assert.notEqual(motionGraphicRenderKey(a, state), motionGraphicRenderKey(a, { ...state, fps: 24 }));
assert.equal(resolveMotionGraphicExportTargets(withHidden, { itemId: 'unused' }, [], []).length, 0);
assert.equal(resolveMotionGraphicExportTargets(withHidden, { itemId: 'unused', includeHiddenTracks: true }, [], []).length, 1);
const windows = buildMotionGraphicExportPlan(withHidden, resolveMotionGraphicExportTargets(
  withHidden, { itemIds: [a.id, b.id] }, [], [],
), { filenameMode: 'xml' });
assert.equal(windows.length, 2);
const splitTargets = resolveMotionGraphicExportTargets(withHidden, { itemIds: [a.id, b.id] }, [asset], []);
assert.deepEqual(buildMotionGraphicExportPlan(withHidden, splitTargets, {}).map(entry => entry.filename),
  [asset.name + '.mov', asset.name + ' (2).mov']);
const collisions = ['ABC/', 'abc?', 'ABC_ (3)', 'ABC_'].map(assetName => ({ ...preferred[0], assetName }));
assert.deepEqual(buildMotionGraphicExportPlan(state, collisions, {}).map(entry => entry.filename),
  ['ABC_.mov', 'abc_ (2).mov', 'ABC_ (3).mov', 'ABC_ (4).mov']);
assert.equal(buildMotionGraphicExportPlan(state, collisions, { filenameMode: 'xml' }).length, 1);
const fullLength = '🚀'.repeat(59);
const longNames = [fullLength + 'A', fullLength + 'B', fullLength].map(assetName => ({ ...preferred[0], assetName }));
assert.deepEqual(buildMotionGraphicExportPlan(state, longNames, {}).map(entry => entry.filename),
  [fullLength + '.mov', fullLength.slice(2) + ' (2).mov', fullLength.slice(2) + ' (3).mov']);
const mixedSymbols = '动'.repeat(77) + '👩‍🚀';
assert.equal(buildMotionGraphicExportPlan(state, [{ ...preferred[0], assetName: mixedSymbols }], {})[0].filename,
  '动'.repeat(77) + '.mov', 'truncate a joined emoji as a unit');

const hiddenTitle = { ...a, track: 'V2', id: 'title', templateId: 'title' };
const visibleAlt = { ...b, id: 'title-alt', templateId: 'title-alt' };
const similar = { ...withHidden, items: [visibleAlt, hiddenTitle] };
for (const field of ['itemId', 'assetId']) {
  assert.deepEqual(resolveMotionGraphicExportTargets(similar, { [field]: 'title' }, [], []), []);
  assert.equal(resolveMotionGraphicExportTargets(similar, { [field]: 'title', includeHiddenTracks: true }, [], [])[0].item.id, 'title');
  assert.equal(resolveMotionGraphicExportTargets(similar, { [field]: 'title-a' }, [], [])[0].item.id, visibleAlt.id);
  assert.throws(() => resolveMotionGraphicExportTargets(similar, { [field]: 'tit' }, [], []), /ambiguous/);
}
const altAsset = { ...asset, id: visibleAlt.templateId };
const titleTemplate = { ...template, id: 'title' };
assert.deepEqual(resolveMotionGraphicExportTargets(similar, { assetId: 'title' }, [altAsset], [titleTemplate]), []);
assert.equal(resolveMotionGraphicExportTargets(state, { assetId: 'title' }, [altAsset], [titleTemplate])[0].assetName, titleTemplate.name);
assert.throws(() => resolveMotionGraphicExportTargets(state, { assetId: 'tit' }, [altAsset], [titleTemplate]), /ambiguous/);
assert.equal(resolveMotionGraphicExportTargets(withHidden, { assetId: 'asset_t' }, [asset], [])[0].item.id, a.id);
const windowXml = timelineToFcpxml(withHidden, { motionGraphicRenderKeys: windows.map(entry => entry.renderKey) });
for (const entry of windows) assert.ok(windowXml.includes(entry.filename));
const onlyHidden = { ...state, tracks: { V1: { hidden: true } } };
assert.equal(resolveMotionGraphicExportTargets(onlyHidden, { assetId: asset.id }, [asset], []).length, 0);
assert.equal(resolveMotionGraphicExportTargets(onlyHidden, { assetId: asset.id, preferTimelineInstance: false }, [asset], []).length, 1);
const included = nleExportState(withHidden, true);
assert.equal(included.tracks.V2.hidden, false);
assert.equal(withHidden.tracks.V2.hidden, true);

const captions: CaptionsData = { enabled: true, template: 'plain', pacing: 'word', sourceItemId: 'missing-audio' };
const animated: TimelineItem = {
  ...b, track: 'V2', name: 'CC title', fadeInFrames: 6, props: { title: 'Visible title', image: '/uploads/overlay.png' },
};
const withOverlays: TimelineState = {
  ...state,
  items: [{ ...a, props: {} }, animated],
  trackOrder: ['V2', 'V1', 'C1'],
  tracks: { V2: { kind: 'video', hidden: true }, V1: { kind: 'video' }, C1: { kind: 'caption', captions } },
  captions,
  captionsHidden: true,
  watermark: { enabled: true, text: 'Project watermark', position: 'br', opacity: 0.7 },
  assets: [asset],
  fxDefs: {},
};
const renderRequests: { state: TimelineState; mode: string }[] = [];
const originalFetch = globalThis.fetch;
try {
  globalThis.fetch = async (url, init) => {
    assert.equal(url, '/render-clip');
    renderRequests.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ path: '/uploads/baked.mp4' }));
  };
  await renderClipMovBlob(withOverlays, animated);
  await bakeClipToVideo(withOverlays, animated);
} finally {
  globalThis.fetch = originalFetch;
}
const [movRequest, bakeRequest] = renderRequests;
assert.equal(movRequest.mode, 'download');
assert.equal(!!movRequest.state.watermark?.enabled, false, 'standalone MOV excludes the project watermark');
assert.equal(movRequest.state.captions, null, 'standalone MOV excludes legacy captions');
assert.equal(captionTrackEntries(movRequest.state).some(entry => entry.captions?.enabled), false);
assert.equal(captionOverlayVisible(movRequest.state), true, 'the CC toggle cannot hide the title in a standalone MOV');
assert.equal(!!movRequest.state.tracks?.V2?.hidden, false, 'an explicitly exported hidden clip is visible in the render');
assert.deepEqual(movRequest.state.items, [{ ...animated, startFrame: 0 }]);
assert.deepEqual(movRequest.state.assets, withOverlays.assets);
assert.deepEqual(movRequest.state.fxDefs, withOverlays.fxDefs);
assert.deepEqual(bakeRequest, {
  ...bakeRequest, mode: 'bake',
  state: { ...withOverlays, selectedId: null, markers: [], transitions: [], items: [{ ...animated, startFrame: 0 }] },
});

const visibleOverlays: TimelineState = { ...withOverlays, tracks: { ...withOverlays.tracks, V2: { kind: 'video' } } };
for (const plan of [nleExportState(visibleOverlays), nleExportState(withOverlays), nleExportState(withOverlays, true)]) {
  assert.equal(plan.captions, null, 'interchange preflight excludes legacy captions for every visibility selection');
  assert.equal(plan.tracks?.C1?.captions, null, 'interchange preflight excludes per-track caption references');
}
assert.deepEqual(nleMotionGraphics(withOverlays).map(item => item.id), [a.id]);
assert.deepEqual(nleMotionGraphics(withOverlays, true).map(item => item.id), [a.id],
  'includeHiddenTracks does not change the separate CC setting');
assert.deepEqual(nleMotionGraphics({ ...withOverlays, captionsHidden: false }, true).map(item => item.id),
  [a.id, animated.id], 'turning CC on restores title animations');
assert.doesNotMatch(timelineToFcpxml(withOverlays, { includeHiddenTracks: true }), /CC title/);
assert.equal(withOverlays.tracks?.V2?.hidden, true);
assert.equal(withOverlays.tracks?.C1?.captions, captions);

const visibleXml = timelineToFcpxml(withHidden);
assert.doesNotMatch(visibleXml, /unused/);
assert.match(visibleXml, /duration="574\/30s"/, 'preserve original extent');
assert.match(timelineToFcpxml(withHidden, { includeHiddenTracks: true }), /unused/);
assert.throws(() => timelineToFcpxml(state, { motionGraphicRenderKeys: ['oldkey'] }), /重新/);
assert.throws(() => timelineToFcpxml(state, { motionGraphicRenderKeys: [windows[0].renderKey] }), /重新/);
const xmlWithRender = timelineToFcpxml(state, { motionGraphicRenderKeys: [key] });
assert.match(xmlWithRender, new RegExp(`name="mg-${key}\\.mov"`));
assert.match(xmlWithRender, new RegExp(`src="file:\\./mg-${key}\\.mov"`));
assert.match(xmlWithRender, /<asset-clip ref="id-mg-/);
assert.doesNotMatch(xmlWithRender, /motion graphic placeholder/);

const xmlWithoutRender = timelineToFcpxml(state);
assert.match(xmlWithoutRender, /motion graphic placeholder/);
assert.doesNotMatch(xmlWithoutRender, new RegExp(`name="mg-${key}\\.mov"`));

const soundTitle = { ...instance, name: 'Sound title', code: 'const Demo=()=> <Audio src="/voice.wav"/>;' };
const soundState = { ...state, items: [soundTitle] };
const mutedTitle = { ...soundTitle, id: 'muted-title', track: 'V2' };
const soundPair = {
  ...soundState, items: [soundTitle, mutedTitle], trackOrder: ['V2', 'V1'],
  tracks: { ...state.tracks, V2: { kind: 'video' as const, muted: true } },
};
const audibleKey = motionGraphicRenderKey(soundTitle, soundPair);
const mutedKey = motionGraphicRenderKey(mutedTitle, soundPair);
assert.notEqual(audibleKey, mutedKey, 'a muted template must not reuse an audible MOV');
assert.equal(motionGraphicDesignKey(soundTitle, soundPair), motionGraphicDesignKey(mutedTitle, soundPair));
assert.equal(motionGraphicRenderKey(instance, soundPair),
  motionGraphicRenderKey({ ...instance, track: 'V2' }, soundPair), 'silent animation stays reusable');
for (const code of ['const G=()=> <div>Video</div>', 'const G=()=> <div>Audio</div>',
  'const G=()=> <div>{/* <Audio /> */}{"<Video />"}</div>']) {
  assert.equal(motionGraphicRenderKey({ ...soundTitle, code }, soundPair),
    motionGraphicRenderKey({ ...mutedTitle, code }, soundPair), 'visible text is not a media component');
  assert.deepEqual(fcpxmlExportWarnings({ ...soundState, items: [{ ...soundTitle, code }] }, {}, { handoff: true }), []);
}
for (const code of ['const G=()=> <Video />', 'const G=()=> <audio />',
  'const G=()=> React.createElement("video")', 'const G=()=> { const Sound = Audio; return <Sound />; }',
  'const Demo=({item})=> React.createElement(/* 音效 */ Audio, {src:item.props.sound})',
  'const Demo=({item})=> { const [Sound] = [// 音效\n Audio]; return <Sound src={item.props.src} /> }',
  'const G=()=> React.createElement(/* 原生标签 */ "audio", {})']) {
  assert.notEqual(motionGraphicRenderKey({ ...soundTitle, code }, soundPair),
    motionGraphicRenderKey({ ...mutedTitle, code }, soundPair));
  assert.ok(fcpxmlExportWarnings({ ...soundState, items: [{ ...soundTitle, code }] }, {}, { handoff: true })
    .some(warning => warning.includes('独立音轨')));
}
assert.throws(() => timelineToFcpxml({ ...soundPair, items: [mutedTitle] },
  { motionGraphicRenderKeys: [audibleKey] }), /已变化/);
for (const order of [soundPair.items, [...soundPair.items].reverse()]) {
  const targets = resolveMotionGraphicExportTargets(soundPair, { itemIds: order.map(item => item.id) }, [], []);
  const plan = buildMotionGraphicExportPlan(soundPair, targets, { filenameMode: 'xml' });
  assert.deepEqual(plan.map(entry => entry.renderKey).sort(), [audibleKey, mutedKey].sort());
  const xml = timelineToFcpxml(soundPair, { motionGraphicRenderKeys: plan.map(entry => entry.renderKey) });
  for (const entry of plan) assert.ok(xml.includes('file:./' + entry.filename));
}
for (const [first, second, muteBoth] of [['V1', 'V2', false], ['V2', 'V1', false], ['V1', 'V2', true]] as const) {
  const timeline = { ...soundPair, trackOrder: [first, second],
    tracks: { ...soundPair.tracks, V1: { kind: 'video' as const, muted: muteBoth } } };
  const targets = resolveMotionGraphicExportTargets(timeline, {
    assetIds: [asset.id, template.id], preferTimelineInstance: false, itemId: mutedTitle.id,
  }, [{ ...asset, code: soundTitle.code }], [{ ...template, code: soundTitle.code }]);
  const plan = buildMotionGraphicExportPlan(timeline, targets, {});
  const rendered: boolean[] = [];
  const result = await runMotionGraphicExportPlan(timeline, plan, async (scene, clip) => {
    const single = standaloneMotionGraphicState(scene, clip);
    rendered.push(!!single.tracks?.[clip.track]?.muted);
    assert.equal(plan.find(entry => entry.item.id === clip.id)?.renderKey, motionGraphicRenderKey(clip, single));
  });
  assert.deepEqual(result.failed, []);
  assert.deepEqual(rendered, [true, false, false], 'standalone assets and templates ignore unrelated track flags');
}
assert.ok(fcpxmlExportWarnings(soundState, {}, { handoff: true })
  .some(warning => warning.includes(soundTitle.name) && warning.includes('独立音轨')));
assert.ok(fcpxmlExportWarnings(soundState, {}, { motionGraphicRenderKeys: [motionGraphicRenderKey(soundTitle, state)] })
  .some(warning => warning.includes(soundTitle.name) && warning.includes('独立音轨')));
for (const captionsHidden of [false, true]) {
  const current = { ...soundState, captionsHidden };
  const warnings = fcpxmlExportWarnings(current, {}, { handoff: true });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Sound title.*独立音轨/);
  assert.equal(nleMotionGraphics(current).length, captionsHidden ? 0 : 1);
  for (const flag of ['hidden', 'muted']) {
    const suppressed = { ...current, tracks: { V1: { kind: 'video' as const, [flag]: true } } };
    assert.deepEqual(fcpxmlExportWarnings(suppressed, {}, { handoff: true }), []);
  }
}
const ccOff = { ...soundState, captionsHidden: true };
assert.match(fcpxmlExportWarnings(ccOff, {})[0], /独立音轨/);
assert.doesNotMatch(timelineToFcpxml(ccOff), /Sound title/);

const twoTargets = [
  ...preferred,
  { ...preferred[0], item: { ...preferred[0].item, id: 'item_title_2', props: { title: 'Second' } } },
];
const twoPlans = buildMotionGraphicExportPlan(state, twoTargets, { filenameMode: 'xml' });
const attempted: string[] = [];
const result = await runMotionGraphicExportPlan(state, twoPlans, async (_timeline, _item, filename) => {
  attempted.push(filename);
  if (attempted.length === 1) throw new Error('render failed');
});
assert.equal(result.exported.length, 1);
assert.equal(result.failed.length, 1);
assert.equal(result.failed[0].error, 'render failed');
assert.equal(attempted.length, 2, 'one failed render must not cancel the rest of the batch');

const proresSchema = MG_VIDEO_TOOL_SCHEMAS.find((tool) => tool.name === 'export_motion_graphic_prores');
assert.ok(proresSchema);
const proresProperties = proresSchema.input_schema.properties;
assert.ok(proresProperties);
assert.ok(proresProperties.filenameMode);
assert.ok(proresProperties.preferTimelineInstance);

const submitExportSchema = GENERATE_TOOL_SCHEMAS.find((tool) => tool.name === 'submit_export');
assert.ok(submitExportSchema);
const submitExportProperties = submitExportSchema.input_schema.properties;
assert.ok(submitExportProperties);
assert.ok(submitExportProperties.motionGraphicRenderKeys);

console.log('mg-export-params.check.ts: all assertions passed');
