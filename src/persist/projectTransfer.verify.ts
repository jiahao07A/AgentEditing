import assert from 'node:assert/strict';
import type { ProjectDoc } from '../editor/types';
import { projectReduce } from '../editor/reduce';
import { createAgentChangeSession, parseAgentChangeLog, rollbackAgentChange } from '../agent/changeLog';
import { makeDraft } from '../editor/store';
import { buildOperation, buildProposal, isProposalStale } from '../agent/proposal';
import { execIsolateVoiceTool } from '../agent/tools/isolate-voice-tools';
import { loadProposalRecord, saveProposal, saveProposalRecord } from './proposalStore';
import { sha256Blob } from './mediaBlobUpload';
import { addDetachedMediaPins, restrictedSources } from './portableProject';
import { mediaAddressKey } from '../editor/mediaRelinkIdentity';
import { pinPortableSources } from './sharedSourceTransfer';
import { unreferencedOf } from './mediaCleanup';
import {
  createProject, loadProject, resetProjectStoreMemory, saveChat, type PersistedChat,
} from './projectStore';
import type { ProjectMeta } from './projectStoreCoordinators';
import {
  getMediaBlob, mediaBlobStoreUsage, putMediaBlob, resetMediaBlobMemory,
} from './mediaBlobStore';
import {
  applyProjectImport,
  buildProjectExport,
  collectUploadSrcs,
  importProjectPackage,
  PROJECT_EXPORT_FORMAT,
  PROJECT_STREAM_FORMAT,
  type ProjectEnvelope,
} from './projectTransfer';
import './agentRuntimeTransfer.verify';
import {
  transferVerifyDoc as doc,
  transferVerifyHashSrc as hashSrc,
  transferVerifyMediaRows as mediaRows,
} from './projectTransferVerifyFixtures';


const importedMeta: ProjectMeta = { id: 'imported', name: 'Imported', updatedAt: 1 };
{
  const hash = 'a'.repeat(64);
  const checkDoc = { ...doc, assets: [{ ...doc.assets[0]!, sourceContentHash: hash,
    sharedSource: { id: 'relocated', stamp: 'old', selection: { portable: true } as never } }] };
  await pinPortableSources(checkDoc, new Map(), async () => ({ stamp: 'new-inode', hash }));
  assert.equal((checkDoc.assets[0]!.sharedSource as { transferHash?: string } | undefined)?.transferHash, hash,
    'relocated shared sources with the same master hash remain portable');
  await pinPortableSources(checkDoc, new Map(), async () => ({ stamp: 'old', hash: 'b'.repeat(64) }));
  assert.equal((checkDoc.assets[0]!.sharedSource as { transferHash?: string }).transferHash, hash,
    'a new observation must not overwrite an existing verified transfer hash');
}
const manifest = `${JSON.stringify({
  format: PROJECT_STREAM_FORMAT,
  type: 'manifest',
  name: 'Stream import',
  exportedAt: '2026-07-31T00:00:00.000Z',
  doc,
})}\n`;


const originalFetch = globalThis.fetch;
const testGlobals = globalThis as unknown as {
  window?: {
    openChatCutDesktop?: {
      editorCredentials(): Promise<{ credential: string; mcpToken: string }>;
    };
  };
};
const originalWindow = testGlobals.window;
testGlobals.window = {
  openChatCutDesktop: {
    editorCredentials: async () => ({ credential: 'project-transfer-test', mcpToken: 'project-transfer-test' }),
  },
};
try {
  const uploads: string[] = [];
  const serverDeletes: string[] = [];
  const serverMedia = new Map<string, string>();
  const serverOwners = new Map<string, string>();
  const resetServerState = () => {
    uploads.length = 0;
    serverDeletes.length = 0;
    serverMedia.clear();
    serverOwners.clear();
  };
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = init?.method ?? 'GET';
    if (url.pathname.startsWith('/media/uploads/')) {
      const body = serverMedia.get(url.pathname);
      return body === undefined
        ? new Response(null, { status: 404 })
        : new Response(method === 'HEAD' ? null : body, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        });
    }
    if (url.pathname === '/upload' && method === 'DELETE') {
      const src = `/media/uploads/${url.searchParams.get('name') ?? ''}`;
      const rollbackToken = url.searchParams.get('rollbackToken') ?? '';
      serverDeletes.push(src);
      if (serverOwners.get(src) === rollbackToken) {
        serverOwners.delete(src);
        serverMedia.delete(src);
      }
      return Response.json({ ok: true });
    }
    if (url.pathname !== '/upload' || method !== 'POST') return new Response(null, { status: 404 });
    assert.equal(url.searchParams.get('ifAbsent'), '1', 'project import always creates server media conditionally');
    const originalName = url.searchParams.get('name') ?? 'file.bin';
    const extension = originalName.match(/(\.[A-Za-z0-9]+)$/)?.[1] ?? '.bin';
    const src = `/media/uploads/${url.searchParams.get('assetId') ?? 'unknown'}${extension}`;
    const body = init?.body instanceof Blob ? await init.body.text() : '';
    uploads.push(src);
    if (serverMedia.has(src)) return Response.json({ path: src, created: false, existing: true });
    const rollbackToken = url.searchParams.get('rollbackToken') ?? '';
    serverMedia.set(src, body);
    serverOwners.set(src, rollbackToken);
    return Response.json({ path: src, created: true, rollbackToken });
  };

  // An attacker-controlled package src never selects the victim's IDB/server
  // identity. Every ProjectDoc reference is rewritten to decoded-byte identity.
  {
    resetMediaBlobMemory();
    resetServerState();
    const victimSrc = '/media/uploads/source.bin';
    serverMedia.set(victimSrc, 'victim-server');
    await putMediaBlob(victimSrc, new Blob(['victim-idb']), {
      name: 'source.bin',
      mime: 'application/octet-stream',
    });
    let publishedDoc: ProjectDoc | undefined;
    const imported = await importProjectPackage(new Blob([manifest, ...mediaRows(victimSrc, 'abc')]), {
      publish: async (staged) => {
        publishedDoc = staged.doc;
        return importedMeta;
      },
    });
    const isolatedSrc = await hashSrc('abc');
    assert.equal(await (await getMediaBlob(victimSrc))?.blob.text(), 'victim-idb');
    assert.equal(serverMedia.get(victimSrc), 'victim-server');
    assert.equal(doc.assets[0]?.src, victimSrc, 'import rewriting never mutates the source or another project document');
    assert.equal(publishedDoc?.assets[0]?.src, isolatedSrc);
    assert.equal(publishedDoc?.timelines[0]?.items[0]?.src, isolatedSrc);
    assert.equal(publishedDoc?.timelines[0]?.items[0]?.denoisedSrc, isolatedSrc);
    assert.equal(await (await getMediaBlob(isolatedSrc))?.blob.text(), 'abc');
    assert.equal(serverMedia.get(isolatedSrc), 'abc');
    assert.deepEqual(imported.mediaMissing, []);
  }

  // A corrupt tail after decoded media discards the isolated staging namespace
  // without touching either the victim identity or a global safe destination.
  {
    resetMediaBlobMemory();
    resetServerState();
    const victimSrc = '/media/uploads/source.bin';
    serverMedia.set(victimSrc, 'victim-server');
    await putMediaBlob(victimSrc, new Blob(['victim-idb']), {
      name: 'source.bin',
      mime: 'application/octet-stream',
    });
    const isolatedSrc = await hashSrc('abc');
    await assert.rejects(() => importProjectPackage(new Blob([
      manifest,
      ...mediaRows(victimSrc, 'abc'),
      `${JSON.stringify({ type: 'corrupt-tail' })}\n`,
    ])), /未知记录/);
    assert.equal(await (await getMediaBlob(victimSrc))?.blob.text(), 'victim-idb');
    assert.equal(serverMedia.get(victimSrc), 'victim-server');
    assert.equal(await getMediaBlob(isolatedSrc), undefined);
    assert.equal(serverMedia.has(isolatedSrc), false);
    assert.equal((await mediaBlobStoreUsage()).records, 1);
  }

  // Equal cryptographic content safely deduplicates distinct package identities.
  {
    resetMediaBlobMemory();
    resetServerState();
    const dedupeDoc = structuredClone(doc);
    dedupeDoc.assets.push({ ...dedupeDoc.assets[0]!, id: 'asset_2', src: '/media/uploads/second.bin' });
    const dedupeManifest = `${JSON.stringify({
      format: PROJECT_STREAM_FORMAT,
      type: 'manifest',
      name: 'Dedupe import',
      exportedAt: '',
      doc: dedupeDoc,
    })}\n`;
    let publishedDoc: ProjectDoc | undefined;
    await importProjectPackage(new Blob([
      dedupeManifest,
      ...mediaRows('/media/uploads/source.bin', 'same'),
      ...mediaRows('/media/uploads/second.bin', 'same'),
    ]), {
      publish: async (staged) => {
        publishedDoc = staged.doc;
        return importedMeta;
      },
    });
    const sharedSrc = await hashSrc('same');
    assert.equal(publishedDoc?.assets[0]?.src, sharedSrc);
    assert.equal(publishedDoc?.assets[1]?.src, sharedSrc);
    assert.deepEqual(uploads, [sharedSrc], 'same bytes publish only one global object');
    assert.equal((await mediaBlobStoreUsage()).records, 1);
  }

  // A pre-existing content-addressed object is reused only after both IDB and
  // server bytes hash equal to the package bytes.
  {
    resetMediaBlobMemory();
    resetServerState();
    const sharedSrc = await hashSrc('same');
    serverMedia.set(sharedSrc, 'same');
    await putMediaBlob(sharedSrc, new Blob(['same']), { name: 'shared.bin', mime: 'application/octet-stream' });
    await importProjectPackage(new Blob([manifest, ...mediaRows('/media/uploads/source.bin', 'same')]), {
      publish: async (staged) => {
        assert.equal(staged.doc.assets[0]?.src, sharedSrc);
        return importedMeta;
      },
    });
    assert.deepEqual(uploads, []);
    assert.equal(await (await getMediaBlob(sharedSrc))?.blob.text(), 'same');
    assert.equal(serverMedia.get(sharedSrc), 'same');
  }

  // A forged occupant at the expected content key forces an import-scoped name;
  // it is never overwritten merely because the package claimed another src.
  {
    resetMediaBlobMemory();
    resetServerState();
    const poisonedContentSrc = await hashSrc('abc');
    serverMedia.set(poisonedContentSrc, 'different-server');
    await putMediaBlob(poisonedContentSrc, new Blob(['different-idb']), {
      name: 'poisoned.bin',
      mime: 'application/octet-stream',
    });
    let isolatedSrc = '';
    await importProjectPackage(new Blob([manifest, ...mediaRows('/media/uploads/source.bin', 'abc')]), {
      publish: async (staged) => {
        isolatedSrc = staged.doc.assets[0]?.src ?? '';
        return importedMeta;
      },
    });
    assert.match(isolatedSrc, /^\/media\/uploads\/import-[A-Za-z0-9-]+-0-[a-f0-9]{24}\.bin$/);
    assert.notEqual(isolatedSrc, poisonedContentSrc);
    assert.equal(await (await getMediaBlob(poisonedContentSrc))?.blob.text(), 'different-idb');
    assert.equal(serverMedia.get(poisonedContentSrc), 'different-server');
    assert.equal(await (await getMediaBlob(isolatedSrc))?.blob.text(), 'abc');
  }

  // Project publication failure rolls back the isolated IDB/server objects and
  // staging namespace while leaving the attacker-named victim identity intact.
  {
    resetMediaBlobMemory();
    resetServerState();
    const victimSrc = '/media/uploads/source.bin';
    serverMedia.set(victimSrc, 'victim-server');
    await putMediaBlob(victimSrc, new Blob(['victim-idb']), {
      name: 'source.bin',
      mime: 'application/octet-stream',
    });
    const isolatedSrc = await hashSrc('rollback');
    await assert.rejects(() => importProjectPackage(
      new Blob([manifest, ...mediaRows(victimSrc, 'rollback')]),
      { publish: async () => { throw new Error('project publish failure'); } },
    ), /project publish failure/);
    assert.equal(await (await getMediaBlob(victimSrc))?.blob.text(), 'victim-idb');
    assert.equal(serverMedia.get(victimSrc), 'victim-server');
    assert.equal(await getMediaBlob(isolatedSrc), undefined);
    assert.equal(serverMedia.has(isolatedSrc), false);
    assert.deepEqual(serverDeletes, [isolatedSrc]);
    assert.equal((await mediaBlobStoreUsage()).records, 1, 'rollback removes all import temporary records');
  }

  // Legacy JSON packages use the same isolated transaction and rollback path.
  {
    resetMediaBlobMemory();
    resetServerState();
    const envelope: ProjectEnvelope = {
      format: PROJECT_EXPORT_FORMAT,
      name: 'Legacy import',
      exportedAt: '',
      doc,
      media: [{
        src: '/media/uploads/source.bin',
        name: 'source.bin',
        mime: 'application/octet-stream',
        bytes: 3,
        dataBase64: 'YWJj',
      }],
    };
    const isolatedSrc = await hashSrc('abc');
    await assert.rejects(() => applyProjectImport(envelope, {
      publish: async (staged) => {
        assert.equal(staged.doc.assets[0]?.src, isolatedSrc);
        throw new Error('legacy project publish failure');
      },
    }), /legacy project publish failure/);
    assert.equal(await getMediaBlob('/media/uploads/source.bin'), undefined);
    assert.equal(await getMediaBlob(isolatedSrc), undefined);
    assert.equal(serverMedia.has(isolatedSrc), false);
    assert.equal((await mediaBlobStoreUsage()).records, 0);
  }
} finally {
  globalThis.fetch = originalFetch;
  if (originalWindow === undefined) delete testGlobals.window;
  else testGlobals.window = originalWindow;
  resetMediaBlobMemory();
}

// Current exports are record streams: the manifest contains ProjectDoc only;
// media bytes follow in bounded chunk records rather than one in-memory media[].
{
  resetProjectStoreMemory();
  resetMediaBlobMemory();
  const originalFilePath = '/Users/private-editor/旅行/源文件.bin';
  const exportDoc = structuredClone(doc);
  exportDoc.assets[0] = {
    ...exportDoc.assets[0]!,
    sourceFilename: '源文件.bin',
    originalFilePath,
  };
  const sourceItem = {
    ...exportDoc.timelines[0]!.items[0]!,
    sourceFilename: '源文件.bin',
    originalFilePath,
  };
  exportDoc.timelines[0]!.items[0] = sourceItem;
  exportDoc.timelines[0]!.multicamGroups = [{
    id: 'group_1',
    referenceAngleId: 'angle_1',
    masterAngleId: 'angle_1',
    syncMethod: 'audio',
    angles: [
      {
        id: 'angle_1',
        itemId: sourceItem.id,
        source: { ...sourceItem },
        label: 'Source',
        offsetFrames: 0,
        confidence: 1,
      },
      {
        id: 'angle_2',
        itemId: sourceItem.id,
        source: { ...sourceItem },
        label: 'Source backup',
        offsetFrames: 0,
        confidence: 1,
      },
    ],
    evidence: [
      { angleId: 'angle_1', method: 'audio', confidence: 1, offsetFrames: 0 },
      { angleId: 'angle_2', method: 'audio', confidence: 1, offsetFrames: 0 },
    ],
    decisions: [],
  }];
  const project = await createProject('Stream export', exportDoc);
  const exportChat: PersistedChat = {
    messages: [],
    llm: [],
    changeLog: [{
      id: 'change_1',
      createdAt: 1,
      summary: 'Imported source',
      operations: [],
      beforeDoc: exportDoc,
      afterRevision: 'after',
      rollbackable: true,
    }],
  };
  await saveChat(project.id, exportChat);
  await putMediaBlob('/media/uploads/source.bin', new Blob(['abc'], { type: 'application/octet-stream' }), {
    name: 'source.bin',
    mime: 'application/octet-stream',
  });
  const exported = await buildProjectExport(project.id, project.name);
  const lines = (await exported.blob.text()).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(lines[0]?.format, PROJECT_STREAM_FORMAT);
  assert.equal(lines[0]?.type, 'manifest');
  assert.equal('media' in (lines[0] ?? {}), false, 'manifest never aggregates media base64 beside ProjectDoc');
  assert.equal(JSON.stringify(lines[0]).includes(originalFilePath), false, 'portable manifests never expose desktop absolute paths');
  const manifestDoc = lines[0]?.doc as ProjectDoc;
  assert.equal(manifestDoc.assets[0]?.sourceFilename, '源文件.bin', 'portable original filenames remain available');
  assert.equal(manifestDoc.assets[0]?.originalFilePath, undefined);
  assert.equal(manifestDoc.timelines[0]?.items[0]?.sourceFilename, '源文件.bin');
  assert.equal(manifestDoc.timelines[0]?.items[0]?.originalFilePath, undefined);
  assert.equal(manifestDoc.timelines[0]?.multicamGroups?.[0]?.angles[0]?.source.originalFilePath, undefined);
  assert.equal(manifestDoc.timelines[0]?.multicamGroups?.[0]?.angles[0]?.source.sourceFilename, '源文件.bin');
  const manifestChat = lines[0]?.chat as PersistedChat;
  const manifestBeforeDoc = (manifestChat.changeLog?.[0] as { beforeDoc?: ProjectDoc } | undefined)?.beforeDoc;
  assert.ok(manifestBeforeDoc);
  assert.equal(manifestBeforeDoc.assets[0]?.originalFilePath, undefined);
  assert.equal(manifestBeforeDoc.timelines[0]?.items[0]?.originalFilePath, undefined);
  assert.equal(manifestBeforeDoc.timelines[0]?.multicamGroups?.[0]?.angles[0]?.source.originalFilePath, undefined);
  assert.equal(manifestBeforeDoc.assets[0]?.sourceFilename, '源文件.bin');
  assert.equal(exportDoc.assets[0]?.originalFilePath, originalFilePath, 'export sanitization never mutates the live document');
  const liveBeforeDoc = (exportChat.changeLog?.[0] as { beforeDoc?: ProjectDoc } | undefined)?.beforeDoc;
  assert.ok(liveBeforeDoc);
  assert.equal(
    liveBeforeDoc.assets[0]?.originalFilePath,
    originalFilePath,
    'chat export sanitization never mutates the saved snapshot',
  );
  assert.deepEqual(lines.slice(1).map((line) => line.type), ['media-start', 'media-chunk', 'media-end']);
}

// Angles that no longer have a live item or pool entry can still be restored.
{
  resetProjectStoreMemory();
  resetMediaBlobMemory();
  const source = structuredClone(doc);
  const timeline = source.timelines[0]!;
  const active = timeline.items[0]!;
  const b = '/media/uploads/unswitched-camera.mp4';
  const voice = '/media/uploads/unswitched-camera-denoised.mp3';
  const restricted = '/media/uploads/restricted-camera.mp4';
  const restrictedVoice = '/media/uploads/restricted-camera-denoised.mp3';
  const selection = {
    id: 'restricted', source: 'restricted-camera', name: 'Restricted angle', tags: '', purpose: '',
    origin: 'local', author: 'Author', license: 'Local use', checked: '2025-01-01',
    allowed: true, portable: false, inSec: 0, outSec: 10, head: 0, tail: 0,
  };
  source.assets.push(
    { id: 'angle-b', src: b, name: 'B', kind: 'video', durationInFrames: 30 },
    { id: 'angle-c', src: restricted, name: 'C', kind: 'video', durationInFrames: 30,
      sharedSource: { id: selection.source, stamp: 'test', selection } },
  );
  const angle = (id: string, src: string, denoisedSrc?: string) => ({
    id, itemId: id, source: { ...active, id, sourceAssetId: id, src, denoisedSrc }, label: id,
    offsetFrames: 0, confidence: 1,
  });
  const legacy = structuredClone(source);
  Reflect.deleteProperty(legacy.assets[2]!.sharedSource!.selection, 'portable');
  assert.equal(restrictedSources(legacy).has(restricted), true, 'a missing distribution flag grants no permission');
  assert.equal(projectReduce(legacy, { type: 'pool.relinkAsset', id: 'angle-c', src: restricted }), legacy,
    'relinking an unverified address must not remove a legacy restriction');
  timeline.multicamGroups = [{
    id: 'persistent-camera', referenceAngleId: 'angle-a', masterAngleId: 'angle-a', syncMethod: 'audio',
    angles: [angle('angle-a', active.src!), angle('angle-b', b, voice), angle('angle-c', restricted, restrictedVoice)], evidence: [],
  }];
  const detached = ['angle-b', 'angle-c'].reduce((input, id) =>
    projectReduce(input, { type: 'pool.removeAsset', id, poolOnly: true }), source);
  const reopened: ProjectDoc = JSON.parse(JSON.stringify(detached));
  const aliases = [restricted + '?cache=1#preview', '/media/uploads/RESTRICTED-CAMERA.MP4', '/media/uploads/%72estricted-camera.mp4#t=1'];
  reopened.assets.push(...aliases.map((src, i) => ({
    id: 'alias-' + i, name: 'Alias', kind: 'video' as const, src, durationInFrames: 30,
  })));
  const refs = collectUploadSrcs(reopened);
  assert.deepEqual(refs, [active.src, ...aliases, b, voice, restricted, restrictedVoice]);
  const fileNames = [b, voice, restricted, restrictedVoice].map(src => src.split('/').at(-1)!);
  assert.deepEqual(unreferencedOf(fileNames.map(name => ({ name, bytes: 1, mtimeMs: 0 })), new Set(refs)), []);
  for (const src of refs) {
    await putMediaBlob(src, new Blob([src], { type: 'application/octet-stream' }), {
      name: src.split('/').at(-1)!, mime: 'application/octet-stream',
    });
  }
  const project = await createProject('Persistent angles', reopened);
  const pack = await buildProjectExport(project.id, project.name);
  const rows = (await pack.blob.text()).trim().split('\n').map(line => JSON.parse(line));
  const media = rows.filter(row => row.type === 'media-start').map(row => row.src);
  assert.deepEqual(media, [active.src, b, voice], 'portable package includes unselected angles while excluding restricted media and its isolated voice');
  const payloads = new Map<string, Buffer[]>();
  let current: Buffer[] | undefined;
  for (const row of rows) {
    if (row.type === 'media-start') { current = []; payloads.set(row.src, current); }
    if (row.type === 'media-chunk') current!.push(Buffer.from(row.data, 'base64'));
    if (row.type === 'media-end') current = undefined;
  }
  assert.equal(Buffer.concat(payloads.get(b)!).toString(), b);
  assert.equal(Buffer.concat(payloads.get(voice)!).toString(), voice);

  const isolated = '/media/uploads/isolated-test.m4a';
  await putMediaBlob(isolated, new Blob(['isolated audio']), { name: 'isolated-test.m4a', mime: 'audio/mp4' });
  for (const portable of [false, true]) {
    const master = { ...source.assets[2]!, sharedSource: {
      id: selection.source, stamp: 'test', selection: { ...selection, portable },
      transferHash: await sha256Blob(new Blob([restricted])),
    } };
    const clip = { ...active, kind: 'video' as const, id: 'interview', src: restricted, sourceAssetId: master.id, denoisedSrc: undefined };
    const base = { ...source, assets: [master], timelines: [{ ...timeline, multicamGroups: [], items: [clip] }] };
    const draft = makeDraft(base);
    const args = { action: 'apply', itemId: clip.id };
    const fetchBefore = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      assert.equal(url, '/api/isolate-voice');
      return Response.json({ path: isolated, strength: 100, sourceRevision: JSON.parse(String(init?.body)).sourceRevision });
    };
    try {
      const result = await execIsolateVoiceTool('isolate_voice', args, {
        ...draft, getCreativeMode: () => null, templates: [], audio: [],
      }) as { ok?: boolean };
      assert.equal(result.ok, true);
    } finally { globalThis.fetch = fetchBefore; }
    const proposal = buildProposal([buildOperation('isolate_voice', args, draft.takeActions())], 'Isolate voice', base, draft.getState());
    if (!portable) {
      const empty = { ...base, assets: [], timelines: [{ ...base.timelines[0]!, items: [] }] };
      const resultState = makeDraft(empty).getState();
      const actionOnly = {
        ...proposal, baseDoc: empty, resultState,
        options: [{ ...proposal.options[0]!, operations: [buildOperation('isolate_voice', args, [
          { type: 'batch', actions: [
            { type: 'addAsset', asset: master },
            { type: 'add', item: { ...clip, src: restricted + '?version=1' } },
            { type: 'setItemDenoise', id: clip.id, denoisedSrc: isolated },
          ] },
        ])] }],
      };
      const applicationOnly = { ...proposal, baseDoc: empty, resultState };
      const resultOnly = { ...proposal, baseDoc: empty };
      for (const restrictions of [
        restrictedSources(empty, { version: 1, phase: 'prepared', proposal: actionOnly }),
        restrictedSources(empty, { version: 1, phase: 'applying', proposal: applicationOnly,
          application: { resultDoc: base, operationCount: 1, startedAt: 1 } }),
        restrictedSources(empty, { version: 1, phase: 'prepared', proposal: resultOnly }),
      ]) {
        assert.ok(restrictions.has(restricted));
        assert.ok(restrictions.has(isolated));
      }
    }
    for (const current of [base, { ...base, assets: [], timelines: [{ ...base.timelines[0]!, items: [] }] }]) {
      const saved = await createProject('Proposal media', current);
      await saveProposal(saved.id, proposal);
      const exported = await buildProjectExport(saved.id, saved.name);
      const records = (await exported.blob.text()).trim().split('\n').map(line => JSON.parse(line));
      assert.ok(records[0].proposal);
      const carried = new Map<string, string>();
      let currentFile = '';
      for (const row of records) {
        if (row.type === 'media-start') { currentFile = row.src; carried.set(currentFile, ''); }
        if (row.type === 'media-chunk') {
          assert.ok(carried.has(currentFile));
          carried.set(currentFile, carried.get(currentFile)! + Buffer.from(row.data, 'base64').toString());
        }
        if (row.type === 'media-end') currentFile = '';
      }
      assert.deepEqual(carried, portable ? new Map([[restricted, restricted], [isolated, 'isolated audio']]) : new Map());
    }
  }
}

// Rollback-only media is still live even after pool deletion and history eviction.
{
  resetProjectStoreMemory();
  resetMediaBlobMemory();
  const src = '/media/uploads/rollback-only.mp4';
  const voice = '/media/uploads/rollback-only-voice.m4a';
  const before = structuredClone(doc);
  const master = before.assets[0]!;
  Object.assign(master, { src, originalFilePath: 'D:/private/rollback-only.mp4', sourceContentHash: 'c'.repeat(64) });
  const pin = (transferHash: string) => ({
    id: 'history-pin', stamp: 'offline', selection: { portable: true } as never, transferHash,
  });
  master.sharedSource = pin(await sha256Blob(new Blob([src])));
  Object.assign(before.timelines[0]!.items[0]!, { src, denoisedSrc: voice, sourceAssetId: master.id });
  const live = structuredClone(doc);
  live.assets[0]!.sharedSource = pin(await sha256Blob(new Blob(['/media/uploads/source.bin'])));
  const project = await createProject('Rollback', live);
  const current = (await loadProject(project.id))!;
  const draft = makeDraft(current);
  draft.commands.setItemDenoise(current.timelines[0]!.items[0]!.id, '/media/uploads/source.bin', 60);
  const pending = buildProposal([buildOperation('isolate_voice', {}, draft.takeActions())], 'Apply existing voice', current, draft.getState());
  await saveProposal(project.id, pending);
  assert.equal(isProposalStale(pending, current), false);
  const row = createAgentChangeSession('Removed source', [], before, current);
  const message = '/media/uploads/message-only.mp4';
  const chat: PersistedChat = { messages: [], llm: [], changeLog: [{ ...row, summary: message }] };
  await saveChat(project.id, chat);
  for (const url of [src, voice, message, live.assets[0]!.src]) {
    await putMediaBlob(url, new Blob([url]), { name: url.split('/').at(-1)!, mime: 'application/octet-stream' });
  }
  const exported = await buildProjectExport(project.id, project.name);
  const rows = (await exported.blob.text()).trim().split('\n').map(line => JSON.parse(line));
  const paths = rows.filter(row => row.type === 'media-start').map(row => row.src);
  assert.ok(paths.includes(src) && paths.includes(voice) && !paths.includes(message), 'rollback-only media must travel without attaching operation prose');
  assert.ok(!JSON.stringify(rows[0]).includes('D:/private'));
  let restored = false;
  const known = new Map(await Promise.all([src, live.assets[0]!.src].map(async key => {
    const digest = await sha256Blob(new Blob([key]));
    return [await hashSrc(key, key.endsWith('.mp4') ? '.mp4' : '.bin'), digest] as const;
  })));
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === '/api/shared-bins') {
      const hash = known.get(JSON.parse(String(init?.body)).src);
      return hash ? Response.json({ hash, stamp: 'imported-inode' }) : Response.json({}, { status: 404 });
    }
    if (url.pathname.startsWith('/media/uploads/')) return new Response(null, { status: 404 });
    if (url.pathname === '/upload') {
      const assetId = url.searchParams.get('assetId') ?? 'file';
      const name = url.searchParams.get('name') ?? 'file.bin';
      const extension = name.match(/(\.[A-Za-z0-9]+)$/)?.[1] ?? '.bin';
      return Response.json({
      ok: true, path: `/media/uploads/${assetId}${extension}`, created: true,
      rollbackToken: url.searchParams.get('rollbackToken'),
      });
    }
    return new Response(null, { status: 404 });
  };
  try {
    const imported = await importProjectPackage(exported.blob, { publish: async staged => {
      const session = parseAgentChangeLog(staged.chat?.changeLog)[0]!;
      const reverted = rollbackAgentChange(session, staged.doc);
      assert.ok(reverted);
      assert.equal(staged.doc.assets[0]!.sharedSource?.stamp, 'imported-inode');
      assert.equal(reverted.assets[0]!.sharedSource?.stamp, 'imported-inode');
      assert.equal(reverted.assets[0]!.src, await hashSrc(src, '.mp4'));
      assert.equal(reverted.assets[0]!.sourceContentHash, master.sourceContentHash);
      assert.equal(reverted.timelines[0]!.items[0]!.denoisedSrc, await hashSrc(voice, '.m4a'));
      restored = true;
      return createProject(staged.name, staged.doc);
    } });
    const importedProposal = await loadProposalRecord(imported.meta.id);
    assert.ok(importedProposal);
    const rebound = await loadProject(imported.meta.id);
    assert.ok(rebound);
    assert.equal(isProposalStale(importedProposal.proposal, rebound), false);
    assert.equal(importedProposal.proposal.resultState.assets?.[0]?.sharedSource?.stamp, 'imported-inode');
    assert.equal(isProposalStale(importedProposal.proposal, { ...rebound, timelines: [{ ...rebound.timelines[0]!, name: 'changed' }] }), true);
    const changed = { ...current, timelines: [{ ...current.timelines[0]!, name: 'edited before transfer' }] };
    const stale = await createProject('Stale proposal', changed);
    const action = buildOperation('add_media', {}, [{ type: 'addAsset', asset: current.assets[0]! }]);
    const applying = buildProposal([action], 'Stale proposal', current, draft.getState());
    await saveProposalRecord(stale.id, { version: 1, phase: 'applying', proposal: applying,
      application: { resultDoc: draft.getDoc(), operationCount: 1, startedAt: 1 } });
    const stalePackage = await buildProjectExport(stale.id, stale.name);
    const staleImport = await importProjectPackage(stalePackage.blob);
    const staleRecord = await loadProposalRecord(staleImport.meta.id);
    assert.ok(staleRecord && staleRecord.phase === 'applying');
    assert.equal(isProposalStale(staleRecord.proposal, (await loadProject(staleImport.meta.id))!), true);
    assert.equal(staleRecord.application.resultDoc.assets[0]!.sharedSource?.stamp, 'imported-inode');
    const replay = staleRecord.proposal.options[0]!.operations[0]!.actions[0]!;
    assert.equal(replay.type === 'addAsset' && replay.asset.sharedSource?.stamp, 'imported-inode');
    const missing = rows.filter(row => row.type === 'manifest');
    await importProjectPackage(new Blob(missing.map(row => JSON.stringify(row) + '\n')), { publish: async staged => {
      const session = parseAgentChangeLog(staged.chat?.changeLog)[0]!;
      assert.equal(session.rollbackable, false, 'body-free v2 import must disable rollback despite same-named media in the receiving cache');
      assert.equal(rollbackAgentChange(session, staged.doc, true), null);
      return createProject(staged.name, staged.doc);
    } });
    await putMediaBlob(src, new Blob(['unverified replacement']), { name: 'rollback-only.mp4', mime: 'video/mp4' });
    const wrongBytes = await buildProjectExport(project.id, project.name);
    assert.ok(wrongBytes.mediaMissing.includes(src), 'a historical source pin rejects mismatched cached bytes');
    assert.doesNotMatch(await wrongBytes.blob.text(), /"type":"media-start","src":"\/media\/uploads\/rollback-only\.mp4"/);
    await importProjectPackage(wrongBytes.blob, { publish: async staged => {
      assert.equal(parseAgentChangeLog(staged.chat?.changeLog)[0]!.rollbackable, false);
      return createProject(staged.name, staged.doc);
    } });
    await putMediaBlob(src, new Blob([src]), { name: 'rollback-only.mp4', mime: 'video/mp4' });
    master.sharedSource = { ...master.sharedSource!, selection: { portable: false } as never };
    await saveChat(project.id, { ...chat, changeLog: [{ ...row, beforeDoc: before }] });
    const restrictedHistory = await buildProjectExport(project.id, project.name);
    const restrictedRows = (await restrictedHistory.blob.text()).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(parseAgentChangeLog(restrictedRows[0].chat.changeLog)[0]!.rollbackable, false);
    assert.ok(!restrictedRows.some(row => row.type === 'media-start' && (row.src === src || row.src === voice)));
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(restored, true);
}

// Pool-only removal leaves a licensed clip with its own immutable identity.
{
  const path = '/media/uploads/detached-shared.mp4';
  const bytes = new Blob(['original']);
  const hash = await sha256Blob(bytes);
  const master = { ...doc.assets[0]!, src: path, sourceContentHash: hash,
    sharedSource: { id: 'shared', stamp: 'original', selection: { portable: true } as never, transferHash: hash } };
  const clip = { ...doc.timelines[0]!.items[0]!, src: path, sourceAssetId: master.id, denoisedSrc: undefined };
  const base = { ...doc, assets: [master], timelines: [{ ...doc.timelines[0]!, items: [clip] }] };
  const detached = projectReduce(base, { type: 'pool.removeAsset', id: master.id, poolOnly: true });
  const project = await createProject('Detached media', detached);
  const put = (blob: Blob) => putMediaBlob(path, blob, { name: 'detached-shared.mp4', mime: 'video/mp4' });
  await put(new Blob(['REPLACEMENT']));
  const wrong = await buildProjectExport(project.id, project.name);
  assert.deepEqual(wrong.mediaMissing, [path]);
  assert.doesNotMatch(await wrong.blob.text(), /"type":"media-chunk"/);
  await put(bytes);
  const valid = await buildProjectExport(project.id, project.name);
  assert.deepEqual(valid.mediaMissing, []);
  assert.match(await valid.blob.text(), /"type":"media-chunk"/);
  const unknown = structuredClone(detached);
  const unknownClip = unknown.timelines[0]!.items[0]!;
  delete unknownClip.sourceContentHash;
  delete unknownClip.sourceRevision;
  delete unknownClip.sourceAssetId;
  unknownClip.sourceAssetDetached = true;
  const unknownProject = await createProject('Unverified detached media', unknown);
  const unverified = await buildProjectExport(unknownProject.id, unknownProject.name);
  assert.deepEqual(unverified.mediaMissing, [path]);
  assert.doesNotMatch(await unverified.blob.text(), /"type":"media-chunk"/);
  const pins = new Map<string, string | undefined>();
  addDetachedMediaPins([detached, base], undefined, pins);
  assert.equal(pins.get(mediaAddressKey(path)), hash, 'a past pool entry cannot authorize a current detached clip');
  const knownDetached = structuredClone(detached);
  knownDetached.timelines[0]!.items[0]!.sourceAssetDetached = true;
  await put(new Blob(['REPLACEMENT']));
  const knownProject = await createProject('Known detached media', knownDetached);
  const knownExport = await buildProjectExport(knownProject.id, knownProject.name);
  assert.deepEqual(knownExport.mediaMissing, [path], 'export excludes detached media whose replacement bytes changed');
  assert.doesNotMatch(await knownExport.blob.text(), /"type":"media-chunk"/);
  const angle = { ...clip, sharedSelect: master.sharedSource.selection, sourceContentHash: hash };
  const angleOnly = { ...detached, timelines: [{ ...detached.timelines[0]!, items: [], multicamGroups: [{
    id: 'multi', referenceAngleId: 'a', masterAngleId: 'a', syncMethod: 'audio' as const, evidence: [],
    angles: ['a', 'b'].map(id => ({ id, label: id, itemId: id, offsetFrames: 0, confidence: 1, source: { ...angle, id } })),
  }] }] };
  const angleProject = await createProject('Detached angles', angleOnly);
  await put(new Blob(['REPLACEMENT']));
  assert.deepEqual((await buildProjectExport(angleProject.id, angleProject.name)).mediaMissing, [path]);
  const empty = { ...base, assets: [], timelines: [{ ...base.timelines[0]!, items: [] }] };
  const onlyProposal = await createProject('Proposal-only media', empty);
  const draft = makeDraft(base);
  draft.commands.setItemVolume(clip.id, 0.5);
  await saveProposal(onlyProposal.id, buildProposal([buildOperation('edit_item', {}, draft.takeActions())], 'Volume', base, draft.getState()));
  await put(new Blob(['REPLACEMENT']));
  const proposal = await buildProjectExport(onlyProposal.id, onlyProposal.name);
  assert.deepEqual(proposal.mediaMissing, [path]);
  assert.doesNotMatch(await proposal.blob.text(), /"type":"media-chunk"/);
}

// Shared image proxies carry the preview hash while the asset identity keeps the original hash.
{
  resetProjectStoreMemory();
  resetMediaBlobMemory();
  const original = new Blob(['original image bytes']);
  const preview = new Blob(['preview image bytes']);
  const originalHash = await sha256Blob(original);
  const previewHash = await sha256Blob(preview);
  const image = {
    id: 'shared-image', name: 'img', kind: 'image' as const,
    src: '/media/uploads/img.preview.jpg', durationInFrames: 150,
    sourceContentHash: originalHash,
    sharedSource: { id: 'shared-image', stamp: 'preview', selection: { portable: true } as never, transferHash: previewHash },
  };
  const imageItem = {
    ...doc.timelines[0]!.items[0]!, id: 'shared-image-clip', kind: 'image' as const,
    src: image.src, sourceAssetId: image.id, sourceContentHash: originalHash,
    denoisedSrc: undefined,
    sharedSelect: { id: 'shared-image', source: 'shared-image', name: 'img', portable: true } as never,
  };
  const imageDoc = { ...doc, assets: [image], timelines: [{ ...doc.timelines[0]!, items: [imageItem] }] };
  const imageProject = await createProject('Shared preview image', imageDoc);
  await putMediaBlob(image.src, preview, { name: 'img.preview.jpg', mime: 'image/jpeg' });
  const imageExport = await buildProjectExport(imageProject.id, imageProject.name);
  assert.deepEqual(imageExport.mediaMissing, []);
  assert.match(await imageExport.blob.text(), /"type":"media-chunk"/);
  const emptyDoc = { ...imageDoc, assets: [], timelines: [{ ...imageDoc.timelines[0]!, items: [] }] };
  const pending = await createProject('Pending preview only', emptyDoc);
  const draft = makeDraft(imageDoc);
  draft.commands.setItemVolume(imageItem.id, 0.5);
  await saveProposal(pending.id, buildProposal([buildOperation('edit_item', {}, draft.takeActions())],
    'Pending preview', imageDoc, draft.getState()));
  const pendingExport = await buildProjectExport(pending.id, pending.name);
  assert.deepEqual(pendingExport.mediaMissing, []);
  assert.match(await pendingExport.blob.text(), /"type":"media-chunk"/);
  await putMediaBlob(image.src, original, { name: 'img.preview.jpg', mime: 'image/jpeg' });
  const replaced = await buildProjectExport(pending.id, pending.name);
  assert.deepEqual(replaced.mediaMissing, [image.src]);
  assert.doesNotMatch(await replaced.blob.text(), /"type":"media-chunk"/);
}

// Both legacy and streamed portable imports sanitize the migrated document and
// nested rollback snapshots before the project publish boundary.
{
  resetMediaBlobMemory();
  const originalFilePath = '/Users/attacker/private/source.bin';
  const maliciousDoc = structuredClone(doc);
  maliciousDoc.assets[0] = {
    ...maliciousDoc.assets[0]!,
    sourceFilename: 'source.bin',
    originalFilePath,
  };
  maliciousDoc.timelines[0]!.items[0] = {
    ...maliciousDoc.timelines[0]!.items[0]!,
    sourceFilename: 'source.bin',
    originalFilePath,
  };
  Object.assign(maliciousDoc.timelines[0]!.items[0]!, { sourceFilename: ['private.mov'] });
  const maliciousItem = maliciousDoc.timelines[0]!.items[0]!;
  maliciousDoc.timelines[0]!.multicamGroups = [{
    id: 'group_untrusted',
    referenceAngleId: 'angle_untrusted_1',
    masterAngleId: 'angle_untrusted_1',
    syncMethod: 'audio',
    angles: [
      {
        id: 'angle_untrusted_1',
        itemId: maliciousItem.id,
        source: { ...maliciousItem },
        label: 'Untrusted',
        offsetFrames: 0,
        confidence: 1,
      },
      {
        id: 'angle_untrusted_2',
        itemId: maliciousItem.id,
        source: { ...maliciousItem },
        label: 'Untrusted backup',
        offsetFrames: 0,
        confidence: 1,
      },
    ],
    evidence: [
      { angleId: 'angle_untrusted_1', method: 'audio', confidence: 1, offsetFrames: 0 },
      { angleId: 'angle_untrusted_2', method: 'audio', confidence: 1, offsetFrames: 0 },
    ],
    decisions: [],
  }];
  const maliciousChat: PersistedChat = {
    messages: [],
    llm: [],
    changeLog: [{
      id: 'change_untrusted',
      createdAt: 1,
      summary: 'Untrusted snapshot',
      operations: [],
      beforeDoc: maliciousDoc,
      afterRevision: 'after',
      rollbackable: true,
    }],
  };
  const assertPublishedPortable = async (staged: {
    doc: ProjectDoc;
    chat?: PersistedChat;
  }): Promise<ProjectMeta> => {
    assert.equal(staged.doc.assets[0]?.originalFilePath, undefined);
    assert.equal(staged.doc.timelines[0]?.items[0]?.originalFilePath, undefined);
    assert.equal(staged.doc.timelines[0]?.items[0]?.sourceFilename, undefined);
    assert.equal(staged.doc.timelines[0]?.multicamGroups?.[0]?.angles[0]?.source.originalFilePath, undefined);
    assert.equal(staged.doc.timelines[0]?.multicamGroups?.[0]?.angles[0]?.source.sourceFilename, undefined);
    const beforeDoc = (staged.chat?.changeLog?.[0] as { beforeDoc?: ProjectDoc } | undefined)?.beforeDoc;
    assert.ok(beforeDoc);
    assert.equal(beforeDoc.assets[0]?.originalFilePath, undefined);
    assert.equal(beforeDoc.timelines[0]?.items[0]?.originalFilePath, undefined);
    assert.equal(beforeDoc.timelines[0]?.items[0]?.sourceFilename, undefined);
    assert.equal(beforeDoc.timelines[0]?.multicamGroups?.[0]?.angles[0]?.source.originalFilePath, undefined);
    assert.equal(beforeDoc.timelines[0]?.multicamGroups?.[0]?.angles[0]?.source.sourceFilename, undefined);
    assert.equal(beforeDoc.assets[0]?.sourceFilename, 'source.bin');
    return importedMeta;
  };
  await importProjectPackage(new Blob([JSON.stringify({
    format: PROJECT_EXPORT_FORMAT,
    name: 'Untrusted v1',
    exportedAt: '',
    doc: maliciousDoc,
    chat: maliciousChat,
    media: [],
  })]), { publish: assertPublishedPortable });
  await importProjectPackage(new Blob([`${JSON.stringify({
    format: PROJECT_STREAM_FORMAT,
    type: 'manifest',
    name: 'Untrusted v2',
    exportedAt: '',
    doc: maliciousDoc,
    chat: maliciousChat,
  })}\n`]), { publish: assertPublishedPortable });
  assert.equal(maliciousDoc.assets[0]?.originalFilePath, originalFilePath, 'import sanitization does not mutate parsed input');
  assert.equal(
    maliciousDoc.timelines[0]?.multicamGroups?.[0]?.angles[0]?.source.originalFilePath,
    originalFilePath,
    'import sanitization leaves nested live sources untouched',
  );
}

console.log('projectTransfer.verify: isolated media identities, hash dedupe, and rollback contracts OK');
