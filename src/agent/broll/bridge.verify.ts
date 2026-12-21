import assert from 'node:assert/strict';
import { addSource, emptyBins } from '../../../shared/shared-bins';
import { makeDraft } from '../../editor/store';
import { activeTimeline } from '../../editor/types';
import { docFromTimeline, createProject, loadProject } from '../../persist/projectStore';
import { listVersions } from '../../persist/versionStore';
import { DEFAULT_EXTERNAL_BRIDGE_PERSISTENCE } from '../external-bridge-persistence-defaults';
import { ExternalBridgeRuntime } from '../external-bridge-runtime';
import { revisionOf } from '../external-edit-session';
import { DEFAULT_AGENT_SETTINGS, saveAgentSettings } from '../settings/agentSettings';
import { restoreRound } from './commit';
import { rememberClaudeRun } from './intent';
import { taskFor } from './task';

const kv = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: { getItem: (key: string) => kv.get(key) ?? null, setItem: (key: string, v: string) => kv.set(key, v) },
});
saveAgentSettings({ ...DEFAULT_AGENT_SETTINGS, sharedMedia: 'edit' });
const bins = emptyBins();
bins.folders = [{ name: '街景', id: 'street' }];
addSource(
  bins,
  { id: 'original', kind: 'video', name: '雨夜', src: '/media/uploads/test.mp4', durationInFrames: 600 },
  30,
  'street',
  { inSec: 6, outSec: 9 },
);
bins.sources[0]!.stamp = 'stamp';
Object.assign(bins.selects[0]!, { allowed: true, origin: 'fixture', license: 'test', checked: '2020-01-01' });
globalThis.fetch = async (url, init) => {
  const data = JSON.parse(String(init?.body));
  if (url === '/api/shared-bins')
    return Response.json(data.action === 'read' ? bins : { '/media/uploads/test.mp4': { stamp: 'stamp' } });
  if (url === '/api/extract-frames')
    return Response.json({ base64: 'YWJj', sourceTimesMs: data.sourceTimesMs, sampleCount: data.sourceTimesMs.length });
  assert.equal(url, '/render-still');
  return Response.json({ frames: data.frames.map((frame: number) => ({ frame, base64: 'YWJj' })) });
};
const base = docFromTimeline({
  fps: 30,
  width: 320,
  height: 180,
  selectedId: null,
  items: [{ id: 'host', kind: 'solid', track: 'V1', name: '原画', startFrame: 0, durationInFrames: 360 }],
});
const { id: projectId } = await createProject('MCP 验收', base);
const live = makeDraft(base);
let shown = false;
let noSpace = true;
const runtime = new ExternalBridgeRuntime(
  projectId,
  'editor',
  () => ({ ...live, getProjectId: () => projectId, getCreativeMode: () => null, templates: [], audio: [] }),
  (snapshot) => { shown = !!snapshot.proposal; },
  {
    ...DEFAULT_EXTERNAL_BRIDGE_PERSISTENCE,
    async saveProject(id, doc) {
      if (noSpace) throw Error('disk full');
      return DEFAULT_EXTERNAL_BRIDGE_PERSISTENCE.saveProject(id, doc);
    },
  },
);
const binding = { projectId, editorInstanceId: 'editor', baseRevision: revisionOf(base) };
const start = (args: Record<string, unknown>) => runtime.execute('begin_edit_session', args, binding) as Promise<{editSessionId:string}>;
const {editSessionId: unbound} = await start({ approvalMode: 'auto' });
const propose = (request: string) => runtime.execute('search_media', {
  editSessionId: unbound, query: '口播', broll: { request, folder: '街景', timedByUser: true },
}, binding) as Promise<any>;
const ask = '仅用共享媒体夹街景，配第4–7秒';
const pending = await propose(ask);
assert.equal(pending.needs_confirmation, true);
assert.equal(taskFor(projectId), undefined);
await runtime.confirmRealTool(pending.confirmationId, true);
const confirmed = await propose(ask);
assert.equal(confirmed.from, 120);
await runtime.execute('discard_edit_session', { editSessionId: unbound }, binding);
const controller = new AbortController();
rememberClaudeRun(projectId, 'turn1', { request: '先看草案。只用共享夹「街景」配片，第4–7秒' }, controller.signal);
const { editSessionId: preview } = await start({ approvalMode: 'auto', __builtinRun: 'turn1' });
const scope = await runtime.execute('search_media', {
  editSessionId: preview, query: '口播', broll: { timedByUser: true },
}, binding) as any;
assert.equal(scope.automatic, false);
assert.equal(scope.from, 120);
await runtime.execute('discard_edit_session', { editSessionId: preview }, binding);
controller.abort();
await assert.rejects(start({ approvalMode: 'auto', __builtinRun: 'turn1' }), /失效/);
const { editSessionId } = (await runtime.execute('begin_edit_session', { approvalMode: 'auto', __clientRequest: '只用共享媒体夹街景，给第4–7秒配片' }, binding)) as {
  editSessionId: string;
};
const call = async (name: string, args: Record<string, unknown>) => {
  const result = (await runtime.execute(name, { ...args, editSessionId }, binding)) as any;
  assert.ok(!result.error, JSON.stringify(result));
  return result;
};
assert.equal(taskFor(projectId), undefined);
const summary = await call('search_media', {
  query: '口播',
  broll: { folder: '街景', use: 'only', timedByUser: true },
});
assert.equal(summary.fps, 30, JSON.stringify(summary));
assert.equal(summary.automatic, true);
assert.equal(summary.from, 120);
assert.equal(summary.to, 210);
const hits = await call('search_media', {
  query: '雨夜',
  broll: { shots: [{ id: 'A', from: 120, to: 210, line: '雨夜', query: '雨夜' }] },
});
const candidate = hits.rows[0].candidates[0].candidate;
const frames = await call('view_asset_frames', { broll: { shot: 'A', candidate } });
assert.ok(frames.__images.length && frames.frames.length === 3);
await call('edit_item', { broll: { shot: 'A', candidate, observed: '模拟观察' } });
const composite = await call('view_timeline_frames', { broll: { shot: 'A' } });
assert.ok(composite.review && composite.__images.length, JSON.stringify(composite));
await call('edit_item', { broll: { shot: 'A', review: composite.review, passed: true, reason: '模拟复核' } });
await call('edit_item', { broll: { finish: true } });
assert.equal(live.getDoc(), base);
const waiting = await call('review_edit_session', { summary: '口播配片' });
assert.equal(waiting.status, 'awaiting_review');
assert.equal(waiting.approvalMode, 'manual');
assert.equal(shown, true);
assert.equal(live.getDoc(), base);
noSpace = false;
await runtime.apply(new Set([0]));
const status = await call('get_edit_session', {});
assert.equal(status.status, 'applied');
assert.ok(
  taskFor(projectId)?.calls.every((n) =>
    ['search_media', 'view_asset_frames', 'edit_item', 'view_timeline_frames'].includes(n),
  ),
);
const after = (await loadProject(projectId))!;
assert.equal(activeTimeline(after).items.length, 2);
const [version] = await listVersions(projectId);
assert.equal(activeTimeline(restoreRound(after, version!)).items.length, 1);
runtime.dispose();
console.log('PASS MCP bridge: scoped search, visible frame receipts, automatic review, save and undo');
