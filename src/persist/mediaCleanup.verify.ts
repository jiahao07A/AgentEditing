// 素材清理纯逻辑检查:引用做差、级联删的独占判定语义(经内存态 projectStore 走真流程)。
// 跑法:npx tsx src/persist/mediaCleanup.check.ts(已挂 verify:persist,随 pretest 执行)。
import assert from 'node:assert/strict';
import { collectAllUploadRefs, deleteSelectedUploads, purgeProjectCascade, scanUnreferenced, unreferencedOf } from './mediaCleanup';
import { markPendingKey } from './sharedKvPending';
import { createProject, listProjectDocIds, purgeProject } from './projectStore';
import { kvGet, kvSet, resetSharedKvMemory } from './sharedKv';
import { listVersions, saveVersion } from './versionStore';
import type { ProjectDoc } from '../editor/types';
import { emptyBins } from '../../shared/shared-bins';

globalThis.fetch = async input => {
  assert.equal(input,'/api/shared-bins');
  return Response.json({...emptyBins(),sources:[{asset:{src:'/media/uploads/shared.mp4'}}]});
};

// ── unreferencedOf:盘面 − 引用 ──────────────────────────────────────────
{
  const files = [
    { name: 'a.mp4', bytes: 10, mtimeMs: 1 },
    { name: '李白_01_开篇.mp3', bytes: 20, mtimeMs: 2 },
    { name: 'kept.png', bytes: 30, mtimeMs: 3 },
  ];
  const refs = new Set(['/media/uploads/kept.png']);
  const orphans = unreferencedOf(files, refs);
  assert.deepEqual(orphans.map((f) => f.name), ['a.mp4', '李白_01_开篇.mp3'], '引用的不进无主清单(中文名照常)');
  console.log('unreferencedOf: OK');
}

{
  const files = ['v.mov', 'camera.jpg', 'camera.webp', 'camera.jpg.bak', 'solo.mov', 'V.ALPHA.WEBM', 'camera.preview.jpg']
    .map(name => ({ name, bytes: 1, mtimeMs: 1 }));
  const refs = new Set(['/media/uploads/v.alpha.webm', '/media/uploads/camera.preview.jpg']);
  assert.deepEqual(unreferencedOf(files, refs).map(file => file.name), ['camera.jpg.bak', 'solo.mov']);
}

// ── 引用并集 + 独占判定(内存态 projectStore) ────────────────────────────
{
  const doc = (src: string): ProjectDoc => ({
    version: 3,
    assets: [{ id: 'a1', name: 'x', kind: 'video', src, durationInFrames: 30 }],
    mediaFolders: [],
    timelines: [{ id: 'tl1', name: '序列 1', fps: 30, width: 1920, height: 1080, selectedId: null, items: [] } as never],
    activeTimelineId: 'tl1',
  } as never);
  const shared = '/media/uploads/shared.mp4';
  const solo = '/media/uploads/solo.mp4';
  const p1 = await createProject('甲', doc(shared));
  const p2 = await createProject('乙', doc(shared));
  const p3 = await createProject('丙', doc(solo));

  let refs = await collectAllUploadRefs();
  assert.ok(refs.has('/media/uploads/shared.mp4'));
  assert.ok(refs.has(shared) && refs.has(solo), '并集含全部引用');

  // 排除 p3 后 solo 无人引用 → 级联删应删;shared 因 p2 仍在 → 保
  refs = await collectAllUploadRefs(p3.id);
  assert.ok(!refs.has(solo) && refs.has(shared), '排除自身后:独占的裸奔,共享的仍被护住');

  // 删掉 p1 后 shared 仍被 p2 引用
  await purgeProject(p1.id);
  refs = await collectAllUploadRefs();
  assert.ok(refs.has(shared), '复制体在,共享素材引用不丢');

  for (const m of [p2, p3]) await purgeProject(m.id);
  assert.equal((await listProjectDocIds()).length, 0, 'purge 后文档清零');
  console.log('collectAllUploadRefs/级联语义: OK');
}

// Snapshots that this build cannot display still own their uploaded media.
{
  const doc: ProjectDoc = {
    version: 3, assets: [], mediaFolders: [],
    timelines: [{ id: 'tl1', name: 'sequence', fps: 30, width: 1920, height: 1080, selectedId: null, items: [] } as never],
    activeTimelineId: 'tl1',
  } as never;
  const project = await createProject('snapshot cleanup safety', doc);
  const futureSrc = '/media/uploads/future-snapshot-only.mp4';
  const snapshots = [{ id: 'future', name: 'newer build', createdAt: 1,
    doc: { ...doc, version: 99, assets: [{ src: futureSrc }] } }];
  await kvSet(`versions:${project.id}`, snapshots);
  assert.deepEqual(await listVersions(project.id), [], 'future versions stay hidden from the display list');
  const spacedSrc = '/media/uploads/readable snapshot only.mp4';
  await saveVersion(project.id, 'readable snapshot', { ...doc, assets: [{ id: 'space', name: 'spaced', kind: 'video', src: spacedSrc, durationInFrames: 30 }] });
  const storedBefore = await kvGet(`versions:${project.id}`);
  const refs = await collectAllUploadRefs();
  assert.ok(refs.has(spacedSrc), 'readable snapshots retain their complete media paths');
  assert.ok(refs.has(futureSrc), 'cleanup protects media owned only by an unreadable snapshot');
  assert.deepEqual(unreferencedOf([{ name: 'future-snapshot-only.mp4', bytes: 1, mtimeMs: 1 }], refs), []);
  assert.deepEqual(await kvGet(`versions:${project.id}`), storedBefore, 'reference collection preserves snapshot bytes');
  assert.ok(!(await collectAllUploadRefs(project.id)).has(futureSrc), 'excluded projects exclude their snapshots too');
  await purgeProject(project.id);
}
// Simulate two windows sharing a remote library. Only A has a local mirror.
for (const scenario of ['scan', 'disconnect', 'after-purge', 'pending', 'packs', 'confirm', 'exclusive', 'incomplete', 'drafts']) {
  resetSharedKvMemory();
  const shared = '/media/uploads/shared.mp4';
  const doc = { version: 3, assets: [{ id: 'asset', src: shared, kind: 'video', name: 'shared', durationInFrames: 30 }],
    mediaFolders: [], timelines: [{ id: 'tl', name: 'timeline', fps: 30, width: 1920, height: 1080, items: [] }], activeTimelineId: 'tl' };
  const remote: Record<string, unknown> = { projects: [{ id: 'A', updatedAt: 1 }], 'project:A': doc };
  const addB = () => {
    remote.projects = [{ id: 'A', updatedAt: 1 }, { id: 'B', updatedAt: 2 }];
    remote['project:B'] = doc;
    remote['versions:B'] = [{ id: 'rollback', doc }];
  };
  if (scenario !== 'scan' && scenario !== 'exclusive') addB();
  let failSnapshot = scenario === 'disconnect';
  let indexReads = 0;
  const deleted: string[] = [];
  const purged: string[] = [];
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    openChatCutDesktop: { projectStore: async (request: { operation: string; projectId: string; key: string; value: unknown }) => {
      if (request.operation === 'entry') {
        const value = remote[request.key];
        if (scenario === 'scan' && request.key === 'projects' && ++indexReads === 2) addB();
        return { found: value !== undefined, value };
      }
      if (request.operation === 'snapshot') {
        if (scenario === 'scan') addB();
        if (failSnapshot) { failSnapshot = false; throw new Error('snapshot failed'); }
        if (scenario === 'incomplete') return { version: 1, entries: { projects: remote.projects } };
        return { version: 1, entries: { ...remote } };
      }
      if (request.operation === 'purge-project') {
        if (scenario === 'after-purge') failSnapshot = true;
        purged.push(request.projectId);
        delete remote['project:' + request.projectId];
        delete remote['versions:' + request.projectId];
        remote.projects = scenario === 'exclusive' ? [] : [{ id: 'B', updatedAt: 2 }];
      }
      return request.operation === 'merge' ? { version: 1, entries: { projects: remote.projects } } : { ok: true };
    } },
  } });
  globalThis.fetch = async (input, init) => {
    if (input === '/api/shared-bins') return Response.json(emptyBins());
    if (input === '/api/plugins') return scenario === 'packs' ? new Response(null, { status: 503 }) : Response.json({ packs: [] });
    if (input === '/upload/list') return Response.json({ files: [
      { name: scenario === 'drafts' ? 'draft only.mov' : 'shared.mp4', bytes: 1, mtimeMs: 1 },
    ] });
    if (init?.method === 'DELETE') {
      deleted.push(String(input));
      if (String(input).endsWith('new-owner.mov')) return new Response(null, { status: 409 });
      if (String(input).endsWith('read-only.mov')) return new Response(null, { status: 500 });
    }
    return Response.json({});
  };
  try {
    if (scenario === 'scan') {
      assert.deepEqual((await scanUnreferenced()).files, []);
      assert.deepEqual(purged, [], '打开清理窗口不得删除并发新建的工程');
    } else if (scenario === 'drafts') {
      const name = 'draft only.mov';
      const draft = { assets: [{ src: '/media/uploads/draft%20only.mov?x=1#clip' }] };
      const proxy = { items: [{ src: '/media/uploads/draft%20only.alpha.webm' }] };
      const pending: Array<[string, unknown]> = [
        ['external-proposal:A', { status: 'drafting', draftCheckpoint: { draftDoc: draft } }],
        ['external-proposal:A', { status: 'awaiting_review', proposal: { resultState: proxy } }],
        ['proposal:A', { options: [{ operations: [{ actions: [{ type: 'addAsset', asset: draft.assets[0] }] }] }] }],
        ['proposal:A', { phase: 'prepared', proposal: { baseDoc: draft } }],
        ['agent-session-proposal:A:next', { phase: 'applying', application: { resultDoc: draft } }],
        ['offline-edit-session:A', { version: 1, draftDoc: proxy }],
        ['chat:A', { changeLog: [{ beforeDoc: draft }] }],
        ['agent-session-chat:A:next', { changeLog: [{ rollbackable: true, beforeDoc: proxy }] }],
      ];
      assert.deepEqual((await scanUnreferenced()).files.map(f => f.name), [name]);
      for (const [key, record] of pending) {
        remote[key] = record;
        assert.deepEqual((await scanUnreferenced()).files, [], key + ' still owns a candidate');
        assert.deepEqual(await deleteSelectedUploads([name]), { deleted: 0, referenced: 1, failed: 0 },
          'recheck a proposal saved after the scan');
        assert.ok(!(await collectAllUploadRefs('A')).has('/media/uploads/' + name));
        delete remote[key];
      }
      remote['external-proposal:A'] = { status: 'cancelled', proposal: { resultState: draft } };
      remote['proposal:A'] = { phase: 'settled', proposal: { baseDoc: draft } };
      remote['agent-session-proposal:A:next'] = { phase: 'settled', application: { resultDoc: draft } };
      remote['chat:A'] = { messages: [{ text: draft.assets[0]!.src }], changeLog: [
        { rollbackable: false, beforeDoc: draft }, { beforeDoc: doc, summary: draft.assets[0]!.src },
      ] };
      remote['agent-session-chat:A:next'] = { changeLog: [{ rollbackable: false, beforeDoc: proxy }] };
      assert.deepEqual((await scanUnreferenced()).files.map(f => f.name), [name], 'settled drafts release their files');
      remote['project:B'] = draft;
      assert.deepEqual((await scanUnreferenced()).files, [], 'an applied draft is protected by the live project');
    } else if (scenario === 'disconnect') {
      await assert.rejects(purgeProjectCascade('A'), /snapshot failed/);
      assert.deepEqual(purged, []);
      assert.deepEqual(deleted, [], '权威快照读取失败不得删除共享素材');
    } else if (scenario === 'after-purge') {
      await assert.rejects(purgeProjectCascade('A'), /工程已删除.*已保留素材/);
      assert.deepEqual(purged, ['A']);
    } else if (scenario === 'incomplete') {
      await assert.rejects(scanUnreferenced(), /索引与正文不完整/);
    } else if (scenario === 'pending') {
      await markPendingKey('versions:B');
      await assert.rejects(scanUnreferenced(), /尚未同步/);
    } else if (scenario === 'packs') {
      await assert.rejects(scanUnreferenced(), /503/);
    } else if (scenario === 'confirm') {
      assert.deepEqual(await deleteSelectedUploads(['shared.mp4']), { deleted: 0, referenced: 1, failed: 0 });
      failSnapshot = true;
      await assert.rejects(deleteSelectedUploads(['shared.mp4']), /snapshot failed/);
      const result = await deleteSelectedUploads(['shared.mp4', 'new-owner.mov', 'read-only.mov', 'free.mov']);
      assert.deepEqual(result, { deleted: 1, referenced: 2, failed: 1 });
      assert.deepEqual(deleted, ['/upload?name=new-owner.mov', '/upload?name=read-only.mov', '/upload?name=free.mov']);
      continue;
    } else {
      assert.equal((await purgeProjectCascade('A')).filesDeleted, 1);
      assert.deepEqual(deleted, ['/upload?name=shared.mp4']);
      continue;
    }
    assert.deepEqual(deleted, []);
    assert.ok(remote['project:B'] && remote['versions:B']);
  } finally {
    Reflect.deleteProperty(globalThis, 'window');
    resetSharedKvMemory();
  }
}
console.log('\nmediaCleanup.check: ALL PASSED');
