import assert from 'node:assert/strict';
import { addSource, checkBins, emptyBins } from '../../../shared/shared-bins';
import { makeDraft, replayActions } from '../../editor/store';
import { activeTimeline } from '../../editor/types';
import { docFromTimeline, createProject, saveProject, loadProject } from '../../persist/projectStore';
import { listVersions } from '../../persist/versionStore';
import { executeTool } from '../tools';
import { saveAgentSettings, DEFAULT_AGENT_SETTINGS, type SharedMediaAccess } from '../settings/agentSettings';
import { validateExternalInvocation } from '../external-tool-schemas';
import { requestedTarget, requestedSelects, requestedRange, requestedSource } from './intent';
import { folderSelects, sessionTask } from './session';
import { commitProposalDocument } from '../proposal-commit';
import { applyToolActions } from '../serverRunProposalRecovery';
import { landProposedOperations, type AgentTurn } from '../useAgentRun';
import { rollbackAgentChange, type AgentChangeSession } from '../changeLog';
import {
  createExternalEditSession,
  captureExternalToolActions,
  externalDraftContext,
  rebaseExternalEditSession,
  reviewExternalEditSession,
} from '../external-edit-session';
import { commitExternalProposal } from '../external-proposal-apply';
import { storedExternalSession } from '../external-bridge-session';
import { restoreRound } from './commit';
import { taskFor, revoke, backgroundGaps, brollRestartRequired, canPlace } from './task';
import { projectServerRunToolResult } from '../serverRunToolResult';
import { batches, points, evidence } from './workflow';
import { shotOperations } from '../proposal';
import { ToolActivation } from '../tool-activation';
import { TOOL_SCHEMAS } from '../tools';
import { brollTools } from './owners';
import { setProjectLicense, registerSource, placeShared, reviewClip } from '../../editor/sharedPlacement';
import { sha256Blob } from '../../persist/mediaBlobUpload';
import { putMediaBlob } from '../../persist/mediaBlobStore';
import { projectExportChunks } from '../../persist/projectTransferStream';
import { pinPortableSources, bindCarriedSources } from '../../persist/sharedSourceTransfer';
import { restrictedSources } from '../../persist/portableProject';
import { validateAgentToolInvocation } from '../execution-policy';

const activation = new ToolActivation(TOOL_SCHEMAS, [
  { role: 'user', content: '给这段口播配片，优先使用共享媒体夹中的「雨夜」' },
]);
assert.deepEqual([...activation.names()].sort(), [...brollTools].sort());
assert.deepEqual(activation.admit('read_project').names(), activation.names());
assert.ok(
  new ToolActivation(TOOL_SCHEMAS, [{ role: 'user', content: '撤回上轮配片' }]).names().includes('read_project'),
);
assert.ok(
  new ToolActivation(TOOL_SCHEMAS, [{ role: 'user', content: '如何使用配片' }]).names().includes('read_project'),
);

assert.equal(requestedTarget('只换镜头 B，保留最后一个镜头不动。'), 'B');
assert.equal(requestedTarget('更换 B，保留选中的镜头。'), 'B');
assert.throws(() => requestedTarget('不要替换镜头「B」，保留其他画面。'));
assert.throws(() => requestedSource('不要使用整个共享库'));
assert.equal(requestedSelects('只用精选雨夜。').required, '雨夜');
assert.equal(requestedSelects('不要用其他素材只用精选雨夜。').required, '雨夜');
assert.throws(() => requestedSelects('不要只用精选雨夜。'));
assert.throws(() => requestedSelects('不排除精选雨夜。'));
assert.throws(() => requestedSelects('不要再排除精选雨夜。'));
assert.deepEqual(requestedSelects('不得使用精选雨夜。').excluded, ['雨夜']);
assert.deepEqual(requestedSelects('禁止使用精选「夜景」所在原片').sources, ['夜景']);
assert.throws(() => requestedSelects('不要使用精选「夜景」，只用精选夜景'));
assert.throws(() => requestedSelects('精选「夜景」另行处理'));
const protectedSpan = requestedRange('只配第4-12秒，第7-9秒保持原样', 30)!;
assert.equal(protectedSpan.spans[0]?.keep, false);
assert.equal(protectedSpan.spans[1]?.keep, true);
for (const text of [
  '只配第4-12秒，保留第7-9秒原画', '只配第4-12秒，跳过第7-9秒', '只配第4-12秒，保留第7-9秒',
  '只配第4-12秒，但请保留第7-9秒', '只配第4-12秒，别动第7-9秒', '只配第4-12秒，避免改动第7-9秒',
]) {
  assert.deepEqual(requestedRange(text, 30), protectedSpan, text);
}
assert.equal(requestedRange('只配第4-7秒，保留本人；第9-12秒配远景', 30)?.spans[0]?.keep, true);
assert.equal(requestedRange('只配第4-12秒，保留原声、字幕和总长', 30)?.spans[0]?.keep, false);
for (const request of [
  '只配 4-12 秒，保留原声，5 秒这帧不要覆盖', '只配 4-12 秒，跳过第 150 帧',
  '只配 4-12 秒，00:05 保留原画', '只配 4-12 秒，从 8 秒开始不要覆盖', '保留 5 秒处的画面',
]) assert.throws(() => requestedRange(request, 30), /完整剪辑范围/, request);
assert.equal(requestedRange('只配 4-12 秒，每段 3 秒，第 5 秒对准动作', 30)?.spans[0]?.keep, false);
assert.equal(requestedRange('制作 9:16 竖屏口播，只配 4-12 秒', 30)?.spans[0]?.keep, false);
assert.equal(requestedRange('第4–7秒不需要补画面，第9–12秒配远景', 30)?.spans[0]?.keep, true);
assert.equal(requestedRange('只配第4–12秒，第7–9秒暂待确认', 30)?.spans[1]?.keep, true);
assert.deepEqual(requestedSelects('不要用精选雨夜。').excluded, ['雨夜']);
for (const text of ['第4–7秒，保留本人；第9–12秒配远景', '第4–7秒不要配画面', '跳过第4–7秒', '第4–7秒留白']) {
  assert.equal(requestedRange(text, 30)?.spans[0]?.keep, true, text);
}
const firstTenRequests = [
  '只给口播前十秒配片，十秒以后保留原画，自动应用',
  'Only add B-roll to the first 10 seconds. Automatically apply.',
  '只配最初的10秒',
  '只给开头的十秒配片',
  '起始十秒配画面',
  '只在头10秒配片',
  '只在最开始的 10 秒配片',
];
for (const request of firstTenRequests) {
  const requested = requestedRange(request, 30);
  assert.equal(requested?.from, 0, request);
  assert.equal(requested?.to, 300, request);
  assert.ok(requested?.spans.some(span => !span.keep && span.from === 0 && span.to === 300), request);
}
assert.deepEqual(requestedRange('Only add B-roll between 2 and 12 seconds. Keep 4 to 6 seconds unchanged.', 30), {
  from: 60, to: 360, spans: [{ from: 60, to: 360, keep: false }, { from: 120, to: 180, keep: true }],
});
assert.deepEqual(requestedRange('只配第四至第十二秒，保留第七至第九秒原画。', 30), protectedSpan);
const ambiguousTimes = [
  '只配口播前半段，后半段原样保留',
  '只配开头十几秒，后面保留原画',
  '只配前一两秒',
  '只配前十来秒',
  '只配前10多秒',
  'Only edit the first few seconds and leave the rest untouched.',
  'Add B-roll from 2 to 12 seconds, but skip the frame at 5 seconds.',
  'Add B-roll only before 00:10.',
  'Add B-roll from 00:02 to 00:10.',
  'Add B-roll from 00:02 to 10 seconds.',
  'Cover the opening fifteen seconds.',
  'Add B-roll at 5s.',
  '只配第一分钟至第二分钟',
  '只配10秒',
  '仅配片十秒',
  '请只用五秒补画面',
  '尾部的10秒配片',
  '只配最后十秒',
  '最初几秒配片',
  '头十来秒配画面',
  '请在0-12秒配片，末尾的三秒保留',
  '只在00:05补画面，剩余部分维持原样',
  '仅在00:05处加个镜头',
  '只在00:05:00配片',
  '在 ０１：０９ 处补配画面',
  '只在开场处配片，其余镜头不动',
  '给9:16竖屏视频的00:05补一个画面',
  '制作9:16竖屏视频只在9:16处补画面',
  '只在9:16处给竖屏口播配片',
  '在9:16的地方给竖屏视频加个镜头',
  '只在9:16配片，原画幅9:16',
  '0–10秒配片，3:45原样保留',
];
for (const request of ambiguousTimes) {
  assert.throws(() => requestedRange(request, 30), /完整剪辑范围/, request);
}
assert.equal(requestedRange('全程给口播配片，保留原声和字幕，每段约三秒，自动应用', 30), undefined);
assert.equal(requestedRange('每个镜头只用三秒，给整个口播配片', 30), undefined);
assert.equal(requestedRange('只换最后一个镜头，先看草案', 30), undefined);
assert.equal(requestedRange('保持 9:16 竖屏，给整条口播配片', 30), undefined);
assert.equal(requestedRange('给宽高比为 9:16 的口播配片', 30), undefined);
assert.equal(requestedRange('Add B-roll throughout. Keep the original audio. Use 3-second clips.', 30), undefined);
const kv = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: { getItem: (k: string) => kv.get(k) ?? null, setItem: (k: string, v: string) => kv.set(k, v) },
});
const policy = (sharedMedia: SharedMediaAccess) => saveAgentSettings({ ...DEFAULT_AGENT_SETTINGS, sharedMedia });
async function verifyRequestedRangeSession() {
  policy('off');
  const doc = docFromTimeline({
    fps: 30, width: 320, height: 180, selectedId: null,
    items: [{ id: 'voice', track: 'V1', startFrame: 0, durationInFrames: 600, kind: 'solid', name: '本人' }],
  });
  const context = (request: string) => ({
    ...makeDraft(doc), getProjectId: () => projectId, templates: [], audio: [], getCreativeMode: () => null,
    getApprovalMode: () => 'auto' as const,
    brollOwner: { id: crypto.randomUUID(), live: () => doc, external: false, request },
  });
  const projectId = crypto.randomUUID();
  for (const request of firstTenRequests) {
    const ctx = context(request);
    await assert.rejects(sessionTask(ctx, 'search_media', { from: 0, to: 600, timedByUser: true }), /用户指定的时间范围/);
    assert.equal(taskFor(projectId), undefined);
    const task = await sessionTask(ctx, 'search_media', { timedByUser: true });
    assert.equal(task.scope.auto, true);
    assert.equal(canPlace(task.scope, 299, 300), true);
    assert.equal(canPlace(task.scope, 299, 301), false);
    assert.equal(canPlace(task.scope, 360, 390), false);
    const result = await executeTool('search_media', {
      query: '口播', broll: { shots: [{ id: 'outside', from: 360, to: 390, line: '口播', query: '口播' }] },
    }, ctx) as { error?: string };
    assert.match(result.error ?? '', /授权范围无效/);
    assert.equal(task.shots.length, 0);
    revoke(projectId);
  }
  for (const request of ambiguousTimes) {
    await assert.rejects(sessionTask(context(request), 'search_media', { from: 0, to: 600 }), /完整剪辑范围/);
    assert.equal(taskFor(projectId), undefined);
  }
  const unrestricted = await sessionTask(context('给整个口播配片，保留原声和字幕'), 'search_media', {});
  assert.equal(canPlace(unrestricted.scope, 360, 390), true);
  assert.equal(canPlace(unrestricted.scope, 599, 600), true);
  revoke(projectId);
}
const bins = emptyBins();
bins.folders.push(
  { id: 'city', name: '城市' },
  { id: 'night', name: '雨夜', parentId: 'city' },
  { id: 'park', name: '公园' },
  { id: 'night2', name: '雨夜', parentId: 'park' },
);
assert.throws(() => folderSelects(bins, '雨夜'), /重名/);
const file = (name: string) => ({
  id: name,
  src: '/media/uploads/' + name + '.mp4',
  name: '雨夜',
  kind: 'video' as const,
  durationInFrames: 600,
});
addSource(bins, file('first'), 30, 'night', { inSec: 6, outSec: 9 });
addSource(bins, file('first'), 30, 'night', { inSec: 15, outSec: 18 });
addSource(bins, file('second'), 30, 'night', { inSec: 2, outSec: 5 });
bins.sources.forEach((s) => (s.stamp = 'current'));
bins.selects.forEach((s, i) =>
  Object.assign(s, {
    name: ['撑开', '过街', '备选'][i],
    allowed: true,
    origin: '测试',
    license: 'fixture',
    checked: '2020-01-01',
  }),
);
checkBins(bins);
assert.equal(bins.sources.length, 2);
let offline = false;
let sent = 0;
let huge = false;
const omitted = projectServerRunToolResult({ __images: [{ base64: 'x'.repeat(800 * 1024) }], review: 'stale' }) as any;
assert.equal(omitted.review, undefined);
assert.equal(omitted.imagesOmitted, true);
globalThis.fetch = async (url, init) => {
  const data = JSON.parse(String(init?.body));
  if (url === '/api/shared-bins')
    return Response.json(
      data.action === 'read'
        ? bins
        : Object.fromEntries(data.srcs.map((src: string) => [src, offline ? null : { stamp: 'current' }])),
    );
  sent++;
  if (url === '/api/extract-frames')
    return Response.json({
      base64: 'fixture',
      sourceTimesMs: data.sourceTimesMs,
      sampleCount: data.sourceTimesMs.length,
    });
  assert.equal(url, '/render-still');
  return Response.json({ frames: data.frames.map((frame: number) => ({ frame, base64: huge ? 'x'.repeat(90 * 1024) : 'fixture' })) });
};
await verifyRequestedRangeSession();
for (const fps of [30, 25]) {
  const base = docFromTimeline({
    fps,
    width: 320,
    height: 180,
    selectedId: null,
    items: [
      { id: 'voice', track: 'V1', startFrame: 0, durationInFrames: 12 * fps, kind: 'solid', name: '本人' },
      { id: 'arrow', track: 'V2', startFrame: 9 * fps, durationInFrames: fps, kind: 'text', name: '箭头' },
    ],
  });
  const audio = structuredClone(base);
  const audioTimeline = activeTimeline(audio);
  audioTimeline.items[0]!.durationInFrames = fps;
  audioTimeline.items.push({ id: 'audio', kind: 'audio', track: 'A1', name: '纯音频', startFrame: 0, durationInFrames: fps * 12 });
  assert.deepEqual(backgroundGaps(audioTimeline, 0, fps * 12), [[fps, fps * 12]]);
  if (fps === 30) {
    const [source] = bins.sources;
    const localDoc = structuredClone(base);
    localDoc.assets.push(source!.asset);
    const localSource = { ...source!, id: source!.asset.id };
    const allowed = setProjectLicense(localDoc, localSource, { ...bins.selects[0]!, source: localSource.id });
    assert.equal(allowed.assets[0]!.sharedSource?.local, true);
    policy('off');
    const id = crypto.randomUUID();
    const draft = makeDraft(allowed);
    const local = {
      ...draft, getProjectId: () => id, templates: [], audio: [], getCreativeMode: () => null,
      getApprovalMode: () => 'auto' as const,
      brollOwner: { id: crypto.randomUUID(), live: () => allowed, external: false, request: '只用本工程，配第0–3秒' },
    };
    const tool = async (name: string, broll: object) => await executeTool(name, { query: '雨夜', broll }, local) as any;
    assert.equal((await tool('search_media', { timedByUser: true })).automatic, true);
    const adjacent = ['A', 'B'].map((name, index) => ({
      id: name, from: index * 45, to: (index + 1) * 45, line: name, query: '撑开',
    }));
    const rows = (await tool('search_media', { shots: adjacent })).rows;
    const check = async (shot: string) => {
      const rendered = await tool('view_timeline_frames', { shot });
      assert.ok(rendered.review, JSON.stringify(rendered));
      if (shot === 'B') assert.equal(rendered.__images.length, rendered.frames.length * 3);
      const judged = await tool('edit_item', { shot, review: rendered.review, passed: true, reason: '已核对各种切点' });
      assert.equal(judged.state, '已核实');
    };
    for (const [i, row] of rows.entries()) {
      const candidate = row.candidates[0].candidate;
      const input = { candidate, shot: row.id };
      assert.ok((await tool('view_asset_frames', input)).__images);
      const trial = { ...input, sourceIn: 180 + 45 * i, observed: '已看源段' };
      if (i) {
        assert.match((await tool('edit_item', trial)).error, /实际源窗/);
        assert.ok((await tool('view_asset_frames', trial)).__images);
      }
      assert.ok((await tool('edit_item', trial)).itemId);
      await check(row.id);
    }
    assert.equal((await tool('edit_item', { finish: true })).needsReview, 'A');
    await check('A');
    assert.equal((await tool('edit_item', { finish: true })).submitted, 2);
    assert.equal(activeTimeline(draft.getDoc()).items.length, 4);
    revoke(id);
    for (const reuse of [true, false]) {
      const pool = structuredClone(base);
      if (reuse) pool.assets.push(source!.asset);
      const registered = registerSource(pool, source!, bins.selects[0]!);
      assert.equal(registered.doc.assets.length, 1);
      assert.equal(registered.asset.sharedSource?.stamp, source!.stamp);
      const manual = makeDraft(registered.doc);
      const id = manual.commands.addMediaItem(registered.asset);
      const placed = () => activeTimeline(manual.getDoc()).items.find((i) => i.id === id)!;
      assert.equal(placed().sharedSelect?.id, bins.selects[0]!.id);
      const copied = structuredClone(manual.getDoc());
      const imported = copied.assets[0]!;
      const fresh = new Blob(['online footage'], { type: 'video/mp4' });
      const sha256 = await sha256Blob(fresh);
      imported.sharedSource!.transferHash = sha256;
      const entries = [{ src: imported.src, sha256 }];
      await bindCarriedSources(copied, entries, async () => ({ stamp: 'copy', hash: sha256 }));
      assert.equal(imported.sharedSource!.stamp, 'copy');
      await assert.rejects(bindCarriedSources(copied, entries, async () => ({ stamp: 'different', hash: 'b'.repeat(64) })));
      assert.equal(imported.sharedSource!.stamp, 'copy');
      const blob = new Blob(['portable'], { type: 'video/mp4' });
      await putMediaBlob(imported.src, blob, { name: imported.name });
      const exportCopy = async (expectMedia: boolean) => {
        const missing: string[] = [];
        const chunks = projectExportChunks({ doc: copied, name: 'test', type: 'manifest', format: 'test', exportedAt: '' },
          null, [imported.src], missing);
        const lines = [];
        for await (const bytes of chunks) lines.push(JSON.parse(new TextDecoder().decode(bytes)));
        assert.equal(lines.some((line) => line.type === 'media-chunk'), expectMedia);
        assert.deepEqual(missing, expectMedia ? [] : [imported.src]);
      };
      await pinPortableSources(copied, new Map(), async () => { throw Error('offline'); });
      await exportCopy(false);
      await pinPortableSources(copied, new Map(), async () => ({ stamp: 'copy', hash: sha256 }));
      const original = globalThis.fetch;
      try {
        globalThis.fetch = async (src) => {
          assert.equal(src, imported.src);
          return new Response(fresh);
        };
        await exportCopy(true);
        // Reusing the same address cannot replace an already verified source.
        await pinPortableSources(copied, new Map(), async () => ({ stamp: 'copy', hash: await sha256Blob(blob) }));
        assert.equal(imported.sharedSource!.transferHash, sha256);
        globalThis.fetch = async () => new Response(blob);
        await exportCopy(false);
        await putMediaBlob(imported.src, fresh, { name: imported.name });
        await exportCopy(true);
      } finally {
        globalThis.fetch = original;
      }
      const restricted = { ...bins.selects[0]!, portable: false };
      const restrictedCopy = structuredClone(manual.getDoc());
      const restrictedAsset = restrictedCopy.assets[0]!;
      restrictedAsset.sourceContentHash = sha256;
      restrictedAsset.sharedSource = { ...restrictedAsset.sharedSource!, selection: restricted, transferHash: sha256 };
      const restrictedClip = activeTimeline(restrictedCopy).items.find(i => i.id === id)!;
      delete restrictedClip.sharedSelect;
      delete restrictedClip.sourceContentHash;
      const movedSrc = '/media/uploads/relinked-restricted.mp4';
      for (const src of [restrictedAsset.src, restrictedAsset.src + '?copy=1#v']) {
        const edit = makeDraft(structuredClone(restrictedCopy));
        const patch = { src, sourceContentHash: undefined, name: 'renamed' };
        const change = reuse ? edit.commands.relinkTimelineItem(id, patch)
          : edit.commands.relinkMediaAsset(restrictedAsset.id, patch);
        assert.equal(change.changed, false, 'unverified relink to the same restricted address must be rejected');
        assert.equal(restrictedSources(edit.getDoc()).has(restrictedAsset.src), true);
      }
      const detached = makeDraft(structuredClone(restrictedCopy));
      detached.commands.batch([{ type: 'pool.removeAsset', id: restrictedAsset.id, poolOnly: true }]);
      const beforeReplace = detached.getDoc();
      detached.commands.replaceItemMedia(id, restrictedAsset.src + '#preview');
      assert.equal(detached.getDoc(), beforeReplace, 'a clip-only license cannot be removed by replacing the same source');
      assert.equal(detached.commands.relinkTimelineItem(id, { src: restrictedAsset.src }).changed, false);
      const relink = (src: string, hash: string) => {
        const edit = makeDraft(structuredClone(restrictedCopy));
        const patch = { src, sourceContentHash: hash };
        if (reuse) edit.commands.relinkTimelineItem(id, patch);
        else edit.commands.relinkMediaAsset(restrictedAsset.id, patch);
        return edit.getDoc();
      };
      const moved = relink(movedSrc, sha256);
      assert.equal(activeTimeline(moved).items.find(i => i.id === id)!.sharedSelect?.portable, false);
      assert.equal(restrictedSources(moved).has(movedSrc), true);
      if (!reuse) {
        assert.equal(moved.assets[0]!.sharedSource?.stamp, restrictedAsset.sharedSource!.stamp);
        assert.equal(moved.assets[0]!.sharedSource?.transferHash, undefined);
      }
      for (const src of [movedSrc, restrictedAsset.src]) {
        const changed = relink(src, 'b'.repeat(64));
        assert.equal(activeTimeline(changed).items.find(i => i.id === id)!.sharedSelect, undefined);
        if (!reuse || src !== restrictedAsset.src) assert.equal(restrictedSources(changed).has(src), false);
      }
      if (reuse) manual.commands.relinkTimelineItem(id, { src: '/media/uploads/new.mp4' });
      else manual.commands.relinkMediaAsset(registered.asset.id, { src: '/media/uploads/new.mp4' });
      assert.equal(placed().sharedSelect, undefined);
    }
  }
  const { id: project } = await createProject('两镜头', base);
  const external = fps === 25;
  let session = createExternalEditSession(base, 'test', 'manual');
  const live = {
    ...makeDraft(base),
    templates: [],
    audio: [],
    getCreativeMode: () => null,
    getProjectId: () => project,
  };
  function newContext() {
    session = createExternalEditSession(base, 'test', 'manual');
    if (external) {
      session.brollIntent = { request: '只配第4–12秒。只用我选的「城市 / 雨夜」夹，自动配片。' };
      return externalDraftContext(session, live);
    }
    return {
      ...live,
      ...makeDraft(base),
      getApprovalMode: () => 'auto' as const,
      brollOwner: {
        id: crypto.randomUUID(),
        external: false,
        live: () => base,
        request: '只用共享媒体夹城市/雨夜，给第4–12秒配片',
      },
    };
  }
  let ctx = newContext();
  const call = async (name: string, b: Record<string, unknown>, rest = {}) => {
    const schema = activation.schemas().find((s) => s.name === name)!;
    const params = { ...rest, broll: b };
    const args = external ? validateExternalInvocation(name, { ...params, editSessionId: session.id }) : params;
    const validated = validateAgentToolInvocation(schema, args, activation.schemas());
    assert.ok(validated.ok, JSON.stringify(validated));
    return (await executeTool(name, validated.args, ctx)) as any;
  };
  const shots = [
    { id: 'A', from: 4 * fps, to: 7 * fps, line: '撑开', query: '撑开', anchor: 5 * fps },
    { id: 'stay', from: 7 * fps, to: 9 * fps, line: '等', keep: true },
    { id: 'B', from: 9 * fps, to: 12 * fps, line: '过街', query: '过街' },
  ];
  const lookup = () => call('search_media', { shots }, { query: '雨夜' });
  const start = (timedByUser = true) =>
    call(
      'search_media',
      { folder: '城市/雨夜', use: 'only', from: 4 * fps, to: 12 * fps, timedByUser },
      { query: '口播' },
    );
  policy('off');
  assert.match((await start()).error, /已关闭/);
  policy('text');
  const catalog = (await executeTool('search_media', { sharedFolder: '城市/雨夜', query: '过街' }, ctx)) as any;
  assert.equal(catalog.total, 1);
  assert.ok(!JSON.stringify(catalog).includes('/media/uploads/'));
  assert.match((await call('search_media', { folder: '不存在' }, { query: '口播' })).error, /用户指定/);
  assert.match((await call('search_media', { folder: '/', timedByUser: true }, { query: '口播' })).error, /用户指定/);
  assert.match((await call('search_media', { from: 0, to: fps, timedByUser: true }, { query: '口播' })).error, /时间范围/);
  assert.equal((await start()).canSendFrames, false);
  const initial = (await lookup()).rows[0].candidates[0].candidate;
  const count = sent;
  assert.ok((await call('view_asset_frames', { shot: 'A', candidate: initial })).error);
  assert.equal(sent, count);
  revoke(project);
  if (!external) {
    const scoped = {
      ...live,
      brollOwner: {
        id: crypto.randomUUID(),
        external: false,
        live: () => base,
        request: '只用共享媒体夹中的「城市 / 雨夜」为产品介绍配片',
      },
    };
    const wrong = (await executeTool('search_media', { query: '雨夜', broll: { folder: '/' } }, scoped)) as any;
    assert.match(wrong.error, /用户指定/);
    const direct = (await executeTool('search_media', { query: '雨夜', broll: {} }, scoped)) as any;
    assert.equal(direct.candidates, 3);
    assert.equal(taskFor(project)?.scope.folder, '城市/雨夜');
    revoke(project);
  }
  if (!external) {
    const prompt = (request: string) => ({
      ...live, ...makeDraft(base), getApprovalMode: () => 'auto' as const,
      brollOwner: { id: crypto.randomUUID(), external: false, live: () => base, request },
    });
    const lookupWith = async (host: ReturnType<typeof prompt>, broll: object) =>
      executeTool('search_media', { query: '雨夜', broll }, host) as Promise<any>;
    const filtered = await executeTool('search_media', { sharedFolder: '城市/雨夜', query: '*' },
      prompt('搜索共享夹「城市/雨夜」，不得使用精选过街。')) as any;
    assert.equal(filtered.total, 2);
    assert.equal(filtered.shared.some((s: {name: string}) => s.name === '过街'), false);
    const limited = prompt('只用共享媒体夹「城市/雨夜」，不要用其他素材只用精选过街。配第4–7秒。');
    const only = await executeTool('search_media', { sharedFolder: '城市/雨夜', query: '*' }, limited) as any;
    assert.deepEqual(only.shared.map((s: {name: string}) => s.name), ['过街']);
    await lookupWith(limited, { timedByUser: true });
    const forced = await lookupWith(limited, { shots: [shots[0]] });
    assert.deepEqual(forced.rows[0].candidates.map((c: {name: string}) => c.name), ['过街']);
    revoke(project);
    const negative = prompt('不要用整个共享库，只用共享媒体夹「城市/雨夜」，只配第4–7秒');
    assert.match((await lookupWith(negative, { folder: '/' })).error, /用户指定/);
    const multi = prompt('优先用共享媒体夹『城市/雨夜』给这段口播配片。第 4–7 秒配撑开雨伞，第 5 秒对准动作。第 7–9 秒保留本人，第 9–12 秒用过街远景');
    const scope = await lookupWith(multi, { timedByUser: true });
    assert.equal(scope.from, 120);
    assert.equal(scope.to, 360);
    assert.equal(scope.spans[1].keep, true);
    assert.ok((await lookupWith(multi, { shots: [{ id:'bad', from:210, to:270, line:'等', query:'雨夜' }] })).error);
    assert.equal((await lookupWith(multi, { shots })).rows.length, 2);
    revoke(project);
    const empty = {
      ...prompt('只用共享媒体夹「城市/雨夜」配片。第4–7秒配片，第7–9秒留白，第9–12秒配片'),
      ...makeDraft(audio),
    };
    empty.brollOwner.live = () => audio;
    assert.equal((await lookupWith(empty, { timedByUser: true })).from, 120);
    assert.equal((await lookupWith(empty, { shots })).rows.length, 2);
    assert.equal(taskFor(project)?.shots[1]?.state, '拦截');
    const skipped = await executeTool('edit_item', { broll: { shot: 'stay', skip: '跳过' } }, empty) as any;
    assert.match(skipped.error, /禁止改动/);
    assert.ok((await lookupWith(empty, { shot: 'stay' })).error);
    assert.equal(taskFor(project)?.shots[1]?.state, '拦截');
    assert.equal(empty.takeActions().length, 0);
    revoke(project);
    const preview = await lookupWith(prompt('先不要改，先给草案。只配第4–7秒'), { timedByUser: true });
    assert.equal(preview.automatic, false);
    assert.equal(preview.canPropose, true);
    revoke(project);
    const advice = await lookupWith(prompt('仅给第4–7秒的配片建议，不要操作'), { timedByUser: true });
    assert.equal(advice.canPropose, false);
    revoke(project);
  }
  policy('preview');
  ctx = newContext();
  assert.equal((await start()).canRegister, false);
  const candidate = (await lookup()).rows[0].candidates[0].candidate;
  await call('view_asset_frames', { shot: 'A', candidate });
  const partial = await call('edit_item', { shot: 'A', candidate, observed: '测试' });
  assert.match(partial.error, /整片引入/);
  assert.equal(ctx.getDoc(), base);
  revoke(project);
  policy('edit');
  ctx = newContext();
  assert.equal((await start(false)).timing, 'leads-only');
  const untimed = (await lookup()).rows[0].candidates[0].candidate;
  await call('view_asset_frames', { shot: 'A', candidate: untimed });
  assert.match((await call('edit_item', { shot: 'A', candidate: untimed, observed: '测试' })).error, /可靠台词时码/);
  assert.equal(ctx.getDoc(), base);
  assert.ok(((await executeTool('edit_item', { adds: [] }, ctx)) as any).error);
  revoke(project);
  assert.ok((await lookup()).error);
  ctx = newContext();
  assert.equal((await start()).automatic, !external);
  const task = taskFor(project)!;
  assert.equal(task.owner, ctx.brollOwner?.id);
  policy('text');
  assert.match((await lookup()).error, /访问权限已变化/);
  policy('edit');
  assert.ok((await call('search_media', { folder: '公园/雨夜' }, { query: '口播' })).error);
  const query = await lookup();
  const sample = (id: string, index: number) => ({
    shot: id,
    candidate: query.rows.find((row: any) => row.id === id).candidates[index].candidate,
  });
  const A = sample('A', 0),
    B = sample('B', 0);
  assert.ok((await call('view_asset_frames', { ...A, candidate: initial })).error);
  const seen: number[] = [];
  async function check(shot: typeof A, passed: boolean) {
    const result = await call('view_asset_frames', shot);
    assert.ok(result.__images, result.error);
    if (shot === A) await call('view_asset_frames', { ...shot, around: 7 * fps });
    const args = { ...shot, observed: '现场判断模拟', actionFrame: 7 * fps };
    const preflight = await call('edit_item', args, { validateOnly: true });
    assert.equal(preflight.valid, true, JSON.stringify({ preflight, fps, shot, frames: result.frames }));
    const trial = await call('edit_item', args);
    assert.ok(trial.itemId, trial.error);
    assert.equal(ctx.getDoc(), base);
    if (shot === A) {
      huge = true;
      const oversized = await call('view_timeline_frames', shot);
      huge = false;
      assert.ok(oversized.error && !oversized.review);
      assert.equal(task.shots[0]?.proof, undefined);
    }
    const timeline = await call('view_timeline_frames', shot);
    assert.ok(timeline.review, timeline.error);
    seen.push(...timeline.frames);
    assert.ok((await call('edit_item', { ...shot, review: 'old', passed, reason: 'late' })).error);
    const decision = await call('edit_item', {
      ...shot,
      review: timeline.review,
      passed,
      reason: passed ? 'OK' : '遮挡箭头',
    });
    assert.equal(decision.state, passed ? '已核实' : '待补');
  }
  await check(A, true);
  if (fps === 30) {
    const alt = task.shots[2]!.candidates.find((c) => c.select.name === '备选')!;
    await check({ shot: 'B', candidate: alt.key }, false);
  }
  await check(B, true);
  assert.equal(new Set(seen).size, 9);
  assert.equal((await call('edit_item', { finish: true })).submitted, 2);
  assert.ok((await call('edit_item', { finish: true })).error);
  const pending = external ? reviewExternalEditSession(captureExternalToolActions(session, 'edit_item', {})) : null;
  const ops = pending
    ? pending.operations
    : shotOperations('edit_item', {}, (ctx as unknown as typeof live).takeActions());
  assert.equal(ops.length, 2);
  if (pending) {
    assert.equal(brollRestartRequired(project, pending.proposal!, pending.id), false, 'matching verified shots survive a reconnect');
    assert.equal(brollRestartRequired(project, pending.proposal!, 'another-session'), true);
  }
  assert.equal(rebaseExternalEditSession({ ...session, operations: ops }, base), null);
  const all = replayActions(
    base,
    ops.flatMap((op) => op.actions),
  );
  assert.equal(all.assets.length, 1);
  assert.equal(activeTimeline(all).items[2]!.srcInFrame, 6 * fps);
  const actions = (external ? ops.slice(1) : ops).flatMap((op) => op.actions);
  const result = replayActions(base, actions);
  const items = activeTimeline(result).items;
  assert.deepEqual(items.slice(0, 2), activeTimeline(base).items);
  assert.equal(items.length, external ? 3 : 4);
  assert.equal(items.at(-1)!.startFrame, 9 * fps);
  assert.equal(items.at(-1)!.srcInFrame, 15 * fps);
  assert.equal(items.at(-1)!.volume, 0);
  assert.ok(activeTimeline(result).tracks?.[items.at(-1)!.track]?.muted);
  const last = items.at(-1)!.id;
  const revision = structuredClone(result);
  const lastClip = activeTimeline(revision).items.at(-1)!;
  lastClip.volume = 1;
  lastClip.keyframes = { volume: [{ frame: 0, value: 1 }] };
  const Bplan = task.shots[2]!.plan!;
  const replacement = {
    ...Bplan,
    replace: last,
    itemId: last,
    select: bins.selects[2]!,
    source: bins.sources[1]!,
    sourceIn: 2 * fps,
  };
  const revised = placeShared(revision, replacement);
  const aliasProject = structuredClone(revision);
  const alias = { ...replacement.source.asset, id: 'other-master', sourceRevision: 'other-source-revision' };
  aliasProject.assets.push(alias);
  const legacy = activeTimeline(aliasProject).items[0]!;
  legacy.src = alias.src;
  legacy.sourceAssetId = undefined;
  legacy.name = 'Edited legacy clip';
  const aliasResult = placeShared(aliasProject, replacement);
  assert.equal(activeTimeline(aliasResult).items[0]!.sourceAssetId, alias.id);
  assert.equal(activeTimeline(aliasResult).items.at(-1)!.sourceAssetId, 'shared-' + replacement.source.id);
  const revisedClip = activeTimeline(revised).items.at(-1)!;
  assert.deepEqual(activeTimeline(revised).items.slice(0, -1), items.slice(0, -1));
  assert.equal(revisedClip.volume, 0);
  assert.equal(revisedClip.keyframes?.volume, undefined);
  assert.equal(revisedClip.id, last);
  assert.equal(revisedClip.src, bins.sources[1]!.asset.src);
  assert.throws(() => placeShared(revision, { ...replacement, sourceIn: 3 * fps }), /不足/);
  assert.throws(() => placeShared(revision, { ...replacement, to: 13 * fps }), /越界/);
  activeTimeline(revision).tracks![lastClip.track]!.locked = true;
  assert.throws(() => placeShared(revision, replacement), /锁定/);
  assert.throws(() => placeShared(result, { ...replacement, replace: items[0]!.id }), /只能换/);
  const locked = reviewClip(result, last, 'lock');
  assert.throws(() => reviewClip(locked, last, 'remove'), /解锁/);
  const removed = reviewClip(result, last, 'remove');
  assert.deepEqual(activeTimeline(removed).items, items.slice(0, -1));
  assert.equal(restrictedSources(result).size, 1);
  let saves = 0;
  const commit = () =>
    commitProposalDocument(
      { projectId: project, actions, before: base, result, versionLabel: 'fixture' },
      {
        saveVersion: async () => assert.fail(),
        saveDoc: async (id, doc) => {
          saves++;
          await saveProject(id, doc);
          throw Error('simulated lost acknowledgement');
        },
        getDoc: () => base,
        isCurrent: () => true,
      },
    );
  const retry = (chosen = actions) => commitProposalDocument(
    { projectId: project, actions: chosen, before: base, result: replayActions(base, chosen), versionLabel: 'failed save' },
    {
      saveVersion: async () => assert.fail(),
      saveDoc: async () => { throw Error('disk full'); },
      getDoc: () => base, isCurrent: () => true,
    },
  );
  const originalRevision = bins.revision;
  bins.revision++;
  await assert.rejects(commit, /授权已改变/);
  bins.revision = originalRevision;
  assert.equal(saves, 0);
  const renamed = structuredClone(base);
  activeTimeline(renamed).name = 'manual';
  await assert.rejects(
    () =>
      commitProposalDocument(
        {
          projectId: project,
          actions,
          before: renamed,
          result: replayActions(renamed, actions),
          versionLabel: 'guard',
        },
        {
          saveVersion: async () => assert.fail(),
          saveDoc: async () => assert.fail(),
          getDoc: () => renamed,
          isCurrent: () => true,
        },
      ),
    /工程、时间线或授权已改变/,
  );
  offline = true;
  await assert.rejects(commit, /离线/);
  assert.equal(saves, 0);
  offline = false;
  assert.equal((await retry(ops[0]!.actions)).status, 'save-failed');
  assert.equal((await retry()).status, 'save-failed');
  assert.equal((await listVersions(project)).length, 1);
  assert.equal(task.submitted, false);
  if (pending) {
    const published: string[] = [];
    let failPublication = true;
    const apply = () => commitExternalProposal({
      projectId: project,
      session: pending,
      proposal: pending.proposal!,
      selected: new Set([1]),
      force: false,
      exposeProposal: true,
      context: live,
      publishStale: () => assert.fail(),
      markTerminal: async () => assert.fail(),
      persistence: {
        saveAutomaticVersion: async () => assert.fail(),
        readExternalProposal: async () => storedExternalSession(pending),
        saveExternalProposal: async (_id, value) => {
          if (failPublication) throw Error('test publication failure');
          published.push(String(value.status));
        },
        saveProject: async (id, doc) => {
          saves++;
          return saveProject(id, doc);
        },
      },
    });
    await assert.rejects(apply, /restored/);
    assert.equal(task.submitted, false);
    assert.equal(task.shots.some((s) => s.state === '已应用'), false);
    assert.equal(activeTimeline(live.getDoc()).items.length, 2);
    assert.equal(saves, 2);
    saves = 0;
    failPublication = false;
    const approved = await apply();
    assert.equal(approved.status, 'committed');
    assert.equal(activeTimeline(live.getDoc()).items.length, 3);
    assert.deepEqual(published, ['applied']);
  } else {
    let changes: AgentChangeSession[] = [];
    const turn = {
      projectId: project,
      baseDoc: base,
      proposalBaseDoc: base,
      runId: task.owner,
      ops: [],
      persistentOps: [],
      draft: makeDraft(base),
      liveEdits: false,
      toolCallCount: 0,
      abortController: new AbortController(),
      assistantText: '自动配片',
      runSessionId: null,
      state: {
        ctxRef: { current: live },
        setMessages: () => {},
        setChangeLog: (update: (prev: AgentChangeSession[]) => AgentChangeSession[]) => {
          changes = update(changes);
        },
      },
    } as unknown as AgentTurn;
    applyToolActions(
      turn,
      {
        runId: task.owner,
        toolCallId: 'finish',
        argsDigest: 'fixture',
        name: 'edit_item',
        args: { broll: { finish: true } },
        result: { submitted: 2 },
        actions,
        baseDoc: base,
      },
      project,
    );
    assert.equal(turn.liveEdits, true);
    assert.equal(turn.ops.length, 2);
    assert.equal(turn.persistentOps.length, 0);
    assert.equal(live.getDoc(), base);
    assert.equal(await landProposedOperations(turn, async () => { throw Error('disk full'); }), null);
    assert.equal(turn.liveEdits, false);
    assert.equal(turn.ops.length, 2);
    assert.equal(live.getDoc(), base);
    await landProposedOperations(turn, async (id, doc) => {
      saves++;
      await saveProject(id, doc);
      throw Error('simulated lost acknowledgement');
    });
    assert.equal(changes.length, 1);
    assert.equal(changes[0]?.operations.length, 2);
    assert.equal(activeTimeline(rollbackAgentChange(changes[0]!, live.getDoc())!).items.length, 2);
    assert.equal(turn.ops.length, 0);
  }
  assert.equal(saves, 1);
  await assert.rejects(commit, /重复提交/);
  assert.equal(saves, 1);
  const saved = (await loadProject(project))!;
  assert.equal(activeTimeline(saved).items.length, items.length);
  const [version] = await listVersions(project);
  assert.equal(activeTimeline(restoreRound(saved, version!)).items.length, 2);
  const selected = makeDraft(saved);
  selected.commands.selectItem(last);
  assert.equal(activeTimeline(restoreRound(selected.getDoc(), version!)).items.length, 2);
  activeTimeline(saved).name = '手工改名';
  assert.throws(() => restoreRound(saved, version!), /其他修改/);
  assert.equal(activeTimeline(saved).name, '手工改名');
  assert.equal((await listVersions(project)).length, 1);
  const nextDoc = (await loadProject(project))!;
  const nextCtx = {
    ...makeDraft(nextDoc),
    getProjectId: () => project,
    getCreativeMode: () => null,
    getApprovalMode: () => 'auto' as const,
    templates: [],
    audio: [],
    brollOwner: {
      id: crypto.randomUUID(),
      external: false,
      live: () => nextDoc,
      request: '只换最后一个镜头，先看草案',
    },
  };
  if (!external) {
    const named = { ...nextCtx, brollOwner: { ...nextCtx.brollOwner, id: crypto.randomUUID(),
        request: '只换镜头「B」，排除精选「过街」所在原片。' } };
    const search = (replace: string) => executeTool('search_media', { query: '街', broll: { replace } }, named) as Promise<any>;
    assert.match((await search('A')).error, /用户明确指定/);
    const bound = await search('B');
    assert.equal(bound.replace, last);
    assert.equal(bound.candidates, 1);
    revoke(project);
  }
  const local = (await executeTool('search_media', { query: '过街', broll: { replace: 'last' } }, nextCtx)) as any;
  assert.equal(local.automatic, false);
  assert.equal(local.from, 9 * fps);
  assert.equal(local.to, 12 * fps);
  assert.equal(local.replace, last);
  assert.equal(nextCtx.takeActions().length, 0);
  revoke(project);
  console.log('PASS', fps, 'fps', external ? 'external B only' : 'built-in auto, alternate', new Set(task.calls));
}
assert.deepEqual(
  batches([...points({ from: 120, to: 210, anchor: 150 }, 360), ...points({ from: 270, to: 360 }, 360)]),
  [[119, 120, 150, 209, 210, 269, 270, 315], [359]],
);
assert.throws(() => evidence({ frames: [1], __images: [{ base64: 'x' }] }, [1, 2]));
assert.throws(() => evidence({ frames: [1], __images: [] }, [1]));
