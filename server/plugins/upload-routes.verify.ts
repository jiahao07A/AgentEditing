import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { createServer, type Plugin, type ViteDevServer } from 'vite';
import { registerMediaReference } from '../media-references.ts';
import type { R2Config } from '../r2.ts';
import type { ImportTokenScope } from '../external-agent/import-token.ts';
import type { UploadRouteDependencies } from './upload-routes.ts';
import {
  abortMultipart,
  chunkedHandoffPost,
  chunkedPut,
  editorFetch,
  jsonResponse,
  multipartInit,
} from './upload-routes.verify-helpers.ts';

const CAP = 8;
const OLD_DEFAULT_BYTES = 10 * 1024 ** 3;
const DECLARED_LARGE_BYTES = OLD_DEFAULT_BYTES + 1;
const ENV_NAMES = ['MEDIA_DIR', 'UPLOAD_MAX_BYTES', 'UPLOAD_MULTIPART_MAX_BYTES',
  'OPENCHATCUT_DATA_DIR', 'OPENCHATCUT_DEV_PROFILE_ID'] as const;
type EnvName = (typeof ENV_NAMES)[number];
const previousEnv = Object.fromEntries(
  ENV_NAMES.map((name) => [name, process.env[name]]),
) as Record<EnvName, string | undefined>;


function restoreEnv(): void {
  for (const name of ENV_NAMES) {
    const value = previousEnv[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}


async function assertMissing(path: string, message: string): Promise<void> {
  await assert.rejects(
    () => stat(path),
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
    message,
  );
}


const directory = await mkdtemp(join(tmpdir(), 'openchatcut-upload-routes-'));
// Runtime profiles are cached at import time. DELETE searches every read root,
// so the fallback as well as the writable media directory must be disposable.
delete process.env.OPENCHATCUT_DEV_PROFILE_ID;
process.env.OPENCHATCUT_DATA_DIR = join(directory, 'profile');
const { seedKeystore } = await import('../keystore.ts');
const { resolveOrHydrateUploadFile, uploadReadDirs } = await import('../media-dir.ts');
const { configuredUploadMaxBytes, DEFAULT_UPLOAD_MAX_BYTES, getUploadObjectToFile } = await import('../r2.ts');
const { importUploadUrl, mintImportToken } = await import('../external-agent/import-token.ts');
const { uploadMultipartPlugin } = await import('./upload-multipart.ts');
const { directR2UploadAllowed, maxUploadBytes, registerUploadRoutes } = await import('./upload-routes.ts');
const r2Config: R2Config = {
  accountId: 'test-account',
  accessKeyId: 'test-access-key',
  secretAccessKey: 'test-secret-key',
  bucket: 'test-bucket',
};
interface R2Fixture {
  chunks: readonly string[];
  contentLength?: number;
  etag: string;
}
const r2Fixtures: Record<string, R2Fixture> = {
  'uploads/header-too-large.bin': {
    chunks: ['x'],
    contentLength: CAP + 1,
    etag: '"header-too-large"',
  },
  'uploads/chunked-too-large.bin': {
    chunks: ['1234', '56789'],
    etag: '"chunked-too-large"',
  },
  'uploads/exact-boundary.bin': {
    chunks: ['1234', '5678'],
    contentLength: CAP,
    etag: '"exact-boundary"',
  },
};
const deletedR2Keys: string[] = [];
const fakeR2Client = {
  async send(command: unknown): Promise<unknown> {
    if (command instanceof GetObjectCommand) {
      const key = command.input.Key ?? '';
      const fixture = r2Fixtures[key];
      if (!fixture) {
        const error = new Error(`missing fake R2 object: ${key}`) as Error & { name: string };
        error.name = 'NoSuchKey';
        throw error;
      }
      return {
        Body: Readable.from(fixture.chunks.map((chunk) => Buffer.from(chunk))),
        ContentLength: fixture.contentLength,
        ContentType: 'application/octet-stream',
        ETag: fixture.etag,
      };
    }
    if (command instanceof HeadObjectCommand) {
      const key = command.input.Key ?? '';
      const fixture = r2Fixtures[key];
      return { ContentLength: fixture?.contentLength, ETag: fixture?.etag };
    }
    if (command instanceof DeleteObjectCommand) {
      deletedR2Keys.push(command.input.Key ?? '');
      return {};
    }
    throw new Error(`unexpected fake R2 command: ${String(command)}`);
  },
} as unknown as Pick<S3Client, 'send'>;

const routeDependencies: UploadRouteDependencies = {
  syncLegacy: async () => undefined,
  resolveUpload: (name) => resolveOrHydrateUploadFile(name, {
    resolveLocal: () => null,
    cloudAvailable: () => true,
    uploadDirectory: () => directory,
    downloadToFile: (objectName, destination) => getUploadObjectToFile(
      objectName,
      destination,
      { config: r2Config, client: fakeR2Client },
    ),
  }),
};
const uploadRoutesPlugin: Plugin = {
  name: 'upload-routes-verification',
  configureServer(vite) {
    registerUploadRoutes(vite, routeDependencies);
  },
};

let server: ViteDevServer | undefined;
try {
  process.env.MEDIA_DIR = directory;
  for (const invalid of ['', '0', '-1', 'not-a-number']) {
    process.env.UPLOAD_MAX_BYTES = invalid;
    assert.equal(
      configuredUploadMaxBytes(),
      null,
      `invalid cap ${JSON.stringify(invalid)} must not become an explicit override`,
    );
    assert.equal(directR2UploadAllowed(true), false);
  }
  process.env.UPLOAD_MAX_BYTES = String(CAP);
  process.env.UPLOAD_MULTIPART_MAX_BYTES = String(12 * 1024 ** 3);
  seedKeystore({ MEDIA_DIR: directory, R2_ENABLED: '0' });
  assert.deepEqual(uploadReadDirs(), [directory, join(directory, 'profile', 'media', 'uploads')]);

  assert.equal(configuredUploadMaxBytes(), CAP);
  assert.equal(maxUploadBytes(), CAP);
  assert.equal(directR2UploadAllowed(true), false);

  server = await createServer({
    root: directory,
    configFile: false,
    appType: 'custom',
    logLevel: 'silent',
    plugins: [uploadMultipartPlugin(), uploadRoutesPlugin],
    server: { host: '127.0.0.1', port: 0 },
  });
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === 'string') throw new Error('upload verification server has no TCP address');
  const origin = `http://127.0.0.1:${address.port}`;
  await writeFile(join(directory, 'active.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const svgDocument = await globalThis.fetch(`${origin}/media/uploads/active.svg`, {
    headers: { 'sec-fetch-dest': 'document' },
  });
  assert.equal(svgDocument.headers.get('content-type'), 'image/svg+xml');
  assert.equal(svgDocument.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(svgDocument.headers.get('content-security-policy'), 'sandbox');
  assert.match(svgDocument.headers.get('content-disposition') ?? '', /^attachment;/,
    'top-level SVG navigation is delivered as a download');
  const ordinaryUi = await editorFetch(`${origin}/upload?name=ui.bin&assetId=ordinary-ui`, {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream' },
    body: 'ui',
  });
  assert.equal(ordinaryUi.status, 200, await ordinaryUi.text());
  assert.equal(await readFile(join(directory, 'ordinary-ui.bin'), 'utf8'), 'ui');

  // Re-importing a project must recognize a matching local reference without
  // publishing another copy or overwriting its external media.
  const original = join(directory, 'source.mov');
  const linkedId = randomUUID();
  const linkedName = `${linkedId}.mov`;
  await writeFile(original, 'original');
  await registerMediaReference(directory, linkedName, original);
  const uploadUrl = `${origin}/upload?name=file.mov&assetId=${linkedId}`;
  const deleteUrl = `${origin}/upload?name=${linkedName}`;
  const existing = await jsonResponse(await editorFetch(`${uploadUrl}&ifAbsent=1`, {
    method: 'POST', body: 'other',
  }));
  assert.equal(existing.created, false);
  assert.equal(existing.contentHash, createHash('sha256').update('original').digest('hex'));
  await assertMissing(join(directory, linkedName), 'an existing reference does not need a local copy');
  const removed = await jsonResponse(await editorFetch(deleteUrl, { method: 'DELETE' }));
  assert.equal(removed.removed, 1);
  assert.equal(await readFile(original, 'utf8'), 'original');

  // Replacing a managed hardlink must detach it and leave the archive intact.
  const managed = join(directory, linkedName);
  await link(original, managed);
  await jsonResponse(await editorFetch(uploadUrl, { method: 'POST', body: 'new' }));
  assert.equal(await readFile(managed, 'utf8'), 'new');
  assert.equal(await readFile(original, 'utf8'), 'original');
  await jsonResponse(await editorFetch(deleteUrl, { method: 'DELETE' }));
  await link(original, managed);
  await jsonResponse(await editorFetch(deleteUrl, { method: 'DELETE' }));
  await assertMissing(managed, 'deleting a managed hardlink removes only the library name');
  assert.equal(await readFile(original, 'utf8'), 'original');

  // A project document or snapshot may only retain the live derivative.
  const projectStore = await import('../storage/sqlite-store.ts');
  // Another tab may save references after the cleanup dialog listed a file.
  // The deleting client is not the authority, even if its snapshot was fresh.
  const direct = 'direct-source.mp4';
  const snapshotFile = 'sound edit.wav';
  const proxy = 'active-take.alpha.webm';
  const remote = new DatabaseSync(projectStore.storePath());
  try {
    await writeFile(join(directory, direct), 'original video');
    await writeFile(join(directory, snapshotFile), 'isolated voice');
    await writeFile(join(directory, proxy), 'active proxy');
    const remove = (name: string) => editorFetch(`${origin}/upload?name=${encodeURIComponent(name)}`, { method: 'DELETE' });
    const assertProtected = async (name: string, contents: string) => {
      const result = await remove(name);
      assert.equal(result.status, 409, 'protected direct upload ' + name);
      assert.match(await result.text(), /仍在使用/);
      assert.equal(await readFile(join(directory, name), 'utf8'), contents);
    };
    await projectStore.sqliteWriteEntry('project:direct', {
      version: 999, items: [{ src: '/media/uploads/direct-source.mp4?version=1#t=0' }],
    });
    await assertProtected(direct, 'original video');
    // Write from another SQLite connection after the first ownership check.
    remote.prepare('INSERT INTO kv(k,v) VALUES (?,?)').run('versions:remote', JSON.stringify([{
      doc: { items: [{ denoisedSrc: '/media/uploads/sound%20edit.wav' }] },
    }]));
    await assertProtected(snapshotFile, 'isolated voice');
    await projectStore.sqliteWriteEntry('project:direct', { items: [
      { src: '/media/uploads/active-take.alpha.webm' },
    ] });
    await assertProtected(proxy, 'active proxy');
    if (process.platform === 'win32') {
      const alias = await remove('ACTIVE-TAKE.ALPHA.WEBM');
      assert.equal(alias.ok, false);
    }
    const draftDoc = { assets: [{ src: '/media/uploads/direct-source.mp4' }] };
    for (const [key, value] of [
      ['external-proposal:draft', { status: 'drafting', draftCheckpoint: { draftDoc } }],
      ['external-proposal:draft', { status: 'awaiting_review', proposal: { resultState: draftDoc } }],
      ['proposal:draft', { phase: 'prepared', proposal: { baseDoc: draftDoc } }],
      ['agent-session-proposal:draft:v2', { phase: 'applying', application: { resultDoc: draftDoc } }],
      ['offline-edit-session:draft', { draftDoc }],
      ['chat:draft', { changeLog: [{ beforeDoc: draftDoc }] }],
      ['agent-session-chat:draft:v2', { changeLog: [{ rollbackable: true, beforeDoc: draftDoc }] }],
    ] as const) {
      await projectStore.sqliteWriteEntry(key, value);
      await assertProtected(direct, 'original video');
      await projectStore.sqliteDeleteEntry(key);
    }
    await projectStore.sqliteWriteEntry('external-proposal:draft', { status: 'cancelled', proposal: { baseDoc: draftDoc } });
    await projectStore.sqliteWriteEntry('proposal:draft', { phase: 'settled', proposal: { baseDoc: draftDoc } });
    await projectStore.sqliteWriteEntry('chat:draft', {
      messages: [{ text: draftDoc.assets[0]!.src }], changeLog: [{ rollbackable: false, beforeDoc: draftDoc }],
    });
    const runtimeKey = 'agent-session-runtime:draft:session2';
    const indexes = [];
    for (const [artifactId, draftBody] of [
      ['base', { version: 1, kind: 'base', text: '', content: '', askOnly: false, references: [], baseDoc: {
        assets: [], timelines: [{ items: [{ id: 'speech', src: '/media/uploads/unrelated-source.mp4' }] }],
      } }],
      ['tool', { version: 1, kind: 'tool', name: 'isolate_voice', toolCallId: 'voice', argsDigest: 'digest',
        args: {}, result: { src: draftDoc.assets[0]!.src },
        actions: [{ type: 'setItemDenoise', id: 'speech', denoisedSrc: '/media/uploads/sound%20edit.wav' }] }],
    ] as const) {
      const body = JSON.stringify(draftBody);
      const record = { projectId: 'draft', artifactId, runId: 'run', kind: 'server-run-draft',
        bodySha256: createHash('sha256').update(body).digest('hex'), createdAt: 1, originalBytes: Buffer.byteLength(body),
        originalChars: body.length, binaryOmitted: false, redacted: false };
      indexes.push(record);
      await projectStore.sqliteWriteEntry('agent-session-artifact:draft:session2:' + artifactId, { ...record, body, version: 1 });
    }
    const runtime = { version: 1, durability: 'local-sidecar', projectId: 'draft', sessionGeneration: 'session2',
      updatedAt: 1, revision: 1, approvals: [], checkpoints: [], artifacts: indexes,
      runs: [{ projectId: 'draft', runId: 'run', status: 'running', artifactIds: ['base', 'tool'] }] };
    await projectStore.sqliteWriteEntry('agent-session-generation:draft', { version: 1, generation: 'session2', clearedAt: 1 });
    await projectStore.sqliteWriteEntry(runtimeKey, runtime);
    assert.equal((await remove(direct)).ok, true, 'tool output cannot protect an unrelated file');
    remote.prepare('DELETE FROM kv WHERE k=?').run('versions:remote');
    await assertProtected(snapshotFile, 'isolated voice');
    await projectStore.sqliteWriteEntry('agent-session-generation:draft', { version: 1, generation: 'session3', clearedAt: 2 });
    const { assertUploadNotReferenced } = await import('../upload-derived-ownership.ts');
    assert.doesNotThrow(() => assertUploadNotReferenced(snapshotFile), 'cleared session artifacts no longer own files');
    await projectStore.sqliteWriteEntry('agent-session-generation:draft', { version: 1, generation: 'session2', clearedAt: 3 });
    await assertProtected(snapshotFile, 'isolated voice');
    await projectStore.sqliteWriteEntry(runtimeKey, { ...runtime, runs: [{ ...runtime.runs[0], status: 'completed' }] });
    assert.equal((await remove(snapshotFile)).ok, true, 'another connection can release an obsolete reference');
  } finally {
    remote.close();
    await projectStore.sqliteDeleteEntry('project:direct');
    await projectStore.sqliteDeleteEntry('versions:remote');
    await projectStore.sqliteDeleteProjectEntries('draft');
  }
  const camera = join(directory, 'active-camera.jpg');
  const alphaMaster = join(directory, 'snapshot-transparent.mov');
  await writeFile(camera, 'original still');
  await writeFile(alphaMaster, 'original movie');
  await projectStore.sqliteWriteEntry('project:derived-safety', { version: 999, assets: [{ src: '/media/uploads/active-camera.preview.jpg' }] });
  await projectStore.sqliteWriteEntry('versions:derived-safety', [{ doc: { items: [{ src: '/media/uploads/snapshot-transparent.alpha.webm' }] } }]);
  try {
    for (const name of ['active-camera.jpg', 'snapshot-transparent.mov']) {
      const protectedResult = await editorFetch(`${origin}/upload?name=${name}`, { method: 'DELETE' });
      assert.equal(protectedResult.status, 409);
      assert.match(await protectedResult.text(), /仍通过预览使用/);
      assert.ok((await stat(join(directory, name))).size > 0);
    }
  } finally {
    await projectStore.sqliteDeleteEntry('project:derived-safety');
    await projectStore.sqliteDeleteEntry('versions:derived-safety');
  }

  const handoffScope: ImportTokenScope = {
    sessionId: 'sess-upload-route',
    assetId: 'handoff-valid',
    assetType: 'image',
    filename: 'ticket.html',
    projectId: 'project-a',
    method: 'POST',
    contentType: 'image/png',
    expectedBytes: 4,
  };
  const handoff = mintImportToken(handoffScope);
  const handoffUrl = importUploadUrl(handoffScope, handoff.token);
  const acceptedHandoff = await globalThis.fetch(`${origin}${handoffUrl}`, {
    method: 'POST',
    headers: { 'content-type': 'image/png' },
    body: 'once',
  });
  assert.equal(acceptedHandoff.status, 200);
  const acceptedUpload = await acceptedHandoff.json() as Record<string, unknown>;
  assert.equal(typeof acceptedUpload.receipt, 'string');
  assert.equal(acceptedUpload.sessionId, handoffScope.sessionId);
  assert.equal(acceptedUpload.assetId, handoffScope.assetId);
  assert.equal(acceptedUpload.contentHash, createHash('sha256').update('once').digest('hex'));
  assert.equal(acceptedUpload.path, '/media/uploads/handoff-valid.sess-upload-route.png');
  assert.equal(await readFile(join(directory, 'handoff-valid.sess-upload-route.png'), 'utf8'), 'once');
  const overlappingScope: ImportTokenScope = {
    ...handoffScope,
    sessionId: 'sess-upload-route-2',
  };
  const overlappingHandoff = mintImportToken(overlappingScope);
  const overlappingUpload = await globalThis.fetch(
    `${origin}${importUploadUrl(overlappingScope, overlappingHandoff.token)}`,
    {
      method: 'POST',
      headers: { 'content-type': 'image/png' },
      body: 'next',
    },
  );
  assert.equal(overlappingUpload.status, 200);
  const overlappingValue = await overlappingUpload.json() as Record<string, unknown>;
  assert.equal(overlappingValue.path, '/media/uploads/handoff-valid.sess-upload-route-2.png');
  assert.notEqual(overlappingValue.path, acceptedUpload.path);
  assert.equal(
    await readFile(join(directory, 'handoff-valid.sess-upload-route.png'), 'utf8'),
    'once',
    'a later handoff for the same asset must not overwrite the first receipt bytes',
  );

  const replay = await globalThis.fetch(`${origin}${handoffUrl}`, { method: 'POST', body: 'again' });
  const replayError = await replay.text();
  assert.equal(replay.status, 401, replayError);
  assert.equal(replayError.includes(handoff.token), false, 'replay errors must not echo ticket bytes');

  const mismatchScope = { ...handoffScope, assetId: 'handoff-mismatch' };
  const mismatch = mintImportToken(mismatchScope);
  const mismatchedUrl = new URL(importUploadUrl(mismatchScope, mismatch.token), origin);
  mismatchedUrl.searchParams.set('name', 'other.bin');
  const mismatchedUpload = await globalThis.fetch(mismatchedUrl, { method: 'POST', body: 'no' });
  const mismatchError = await mismatchedUpload.text();
  assert.equal(mismatchedUpload.status, 401, mismatchError);
  assert.equal(mismatchError.includes(mismatch.token), false, 'mismatch errors must not echo ticket bytes');
  assert.equal(JSON.stringify(await readdir(directory)).includes(mismatch.token), false);

  const shortScope = { ...handoffScope, sessionId: 'sess-short', assetId: 'handoff-short' };
  const shortToken = mintImportToken(shortScope);
  const shortUpload = await globalThis.fetch(`${origin}${importUploadUrl(shortScope, shortToken.token)}`, {
    method: 'POST',
    headers: { 'content-type': shortScope.contentType },
    body: 'abc',
  });
  assert.equal(shortUpload.status, 400, await shortUpload.text());
  await assertMissing(join(directory, 'handoff-short.png'), 'short handoff body must not publish a file');

  const typeScope = { ...handoffScope, sessionId: 'sess-type', assetId: 'handoff-type' };
  const typeToken = mintImportToken(typeScope);
  const typeMismatch = await globalThis.fetch(`${origin}${importUploadUrl(typeScope, typeToken.token)}`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: 'once',
  });
  assert.equal(typeMismatch.status, 401, await typeMismatch.text());
  await assertMissing(join(directory, 'handoff-type.png'), 'wrong-MIME handoff must not publish a file');

  const overflowScope = { ...handoffScope, sessionId: 'sess-overflow', assetId: 'handoff-overflow' };
  const overflowToken = mintImportToken(overflowScope);
  const externalOverflow = await chunkedHandoffPost(
    origin,
    importUploadUrl(overflowScope, overflowToken.token),
    overflowScope.contentType,
    [Buffer.from('abc'), Buffer.from('de')],
  );
  assert.equal(externalOverflow.status, 413, externalOverflow.body);
  await assertMissing(join(directory, 'handoff-overflow.png'), 'overflow handoff must remove its partial file');

  const declaredRaw = await editorFetch(`${origin}/upload?name=raw.bin&assetId=raw-declared`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(CAP + 1),
    },
    body: Buffer.alloc(CAP + 1, 1),
  });
  assert.equal(declaredRaw.status, 413, await declaredRaw.text());
  await assertMissing(join(directory, 'raw-declared.bin'), 'declared raw overflow must not publish a file');

  // Only the presign-policy check needs R2 enabled. Ordinary writes stay offline.
  seedKeystore({
    MEDIA_DIR: directory,
    R2_ACCOUNT_ID: r2Config.accountId,
    R2_ACCESS_KEY_ID: r2Config.accessKeyId,
    R2_SECRET_ACCESS_KEY: r2Config.secretAccessKey,
    R2_BUCKET: r2Config.bucket,
    R2_ENABLED: '1',
    R2_PRESIGN: '1',
  });
  const presign = await jsonResponse(await editorFetch(`${origin}/upload/presign`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'proxy.bin', assetId: 'proxy-overflow' }),
  }));
  assert.equal(presign.mode, 'proxy', 'an explicit cap must suppress direct R2 PUT');
  assert.equal(presign.enabled, false);
  assert.equal(typeof presign.uploadUrl, 'string');
  const proxyOverflow = await chunkedPut(origin, String(presign.uploadUrl), [
    Buffer.alloc(CAP / 2, 2),
    Buffer.alloc(CAP / 2 + 1, 3),
  ]);
  assert.equal(proxyOverflow.status, 413, proxyOverflow.body);
  await assertMissing(join(directory, 'proxy-overflow.bin'), 'chunked proxy overflow must not publish a file');
  assert.equal(
    (await readdir(directory)).some((name) => name.includes('raw-declared') || name.includes('proxy-overflow')),
    false,
    'rejected raw/proxy uploads must remove temporary parts',
  );

  const oversizedInit = await multipartInit(origin, { name: 'too-large.bin', size: CAP + 1 });
  assert.equal(oversizedInit.response.status, 413, JSON.stringify(oversizedInit.json));
  assert.deepEqual(
    await readdir(join(directory, '.multipart')).catch(() => [] as string[]),
    [],
    'oversized multipart init must not leave a session',
  );

  const declaredPartSession = await multipartInit(origin, {
    name: 'declared-part.bin',
    assetId: 'declared-part',
    size: CAP,
  });
  assert.equal(declaredPartSession.response.status, 200, JSON.stringify(declaredPartSession.json));
  const declaredPartId = String(declaredPartSession.json.uploadId);
  const declaredPart = await editorFetch(`${origin}/upload/multipart/part?uploadId=${declaredPartId}&part=1`,
  {
    method: 'PUT',
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(CAP + 1),
    },
    body: Buffer.alloc(CAP + 1, 4),
  },);
  assert.ok(declaredPart.status >= 400, `declared over-slot part was accepted: ${await declaredPart.text()}`);
  assert.deepEqual(
    await readdir(join(directory, '.multipart', declaredPartId)),
    ['meta.json'],
    'declared over-slot part must remove its temporary file',
  );
  const declaredComplete = await editorFetch(`${origin}/upload/multipart/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ uploadId: declaredPartId }),
  });
  assert.equal(declaredComplete.status, 400, await declaredComplete.text());
  await assertMissing(join(directory, 'declared-part.bin'), 'an over-slot part must not become completable');
  await abortMultipart(origin, declaredPartId);

  const streamedPartSession = await multipartInit(origin, {
    name: 'streamed-part.bin',
    assetId: 'streamed-part',
    size: CAP,
  });
  assert.equal(streamedPartSession.response.status, 200, JSON.stringify(streamedPartSession.json));
  const streamedPartId = String(streamedPartSession.json.uploadId);
  const streamedPart = await chunkedPut(
    origin,
    `/upload/multipart/part?uploadId=${streamedPartId}&part=1`,
    [Buffer.alloc(CAP / 2, 5), Buffer.alloc(CAP / 2 + 1, 6)],
  );
  assert.ok(streamedPart.status >= 400, `chunked over-slot part was accepted: ${streamedPart.body}`);
  assert.deepEqual(
    await readdir(join(directory, '.multipart', streamedPartId)),
    ['meta.json'],
    'streamed over-slot part must remove its temporary file',
  );
  const streamedComplete = await editorFetch(`${origin}/upload/multipart/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ uploadId: streamedPartId }),
  });
  assert.equal(streamedComplete.status, 400, await streamedComplete.text());
  await assertMissing(join(directory, 'streamed-part.bin'), 'actual over-slot bytes must not become completable');
  await abortMultipart(origin, streamedPartId);

  seedKeystore({ R2_ENABLED: '0' });
  const exactBytes = Buffer.alloc(CAP, 7);
  const expectedContentHash = createHash('sha256').update(exactBytes).digest('hex');
  const exactSingle = await jsonResponse(await editorFetch(`${origin}/upload?name=exact-single.bin&assetId=exact-single`,
  {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream' },
    body: exactBytes,
  },));
  assert.equal(exactSingle.bytes, CAP);
  assert.equal(exactSingle.contentHash, expectedContentHash, 'single-shot response returns streamed SHA-256');
  const exactMultipartSession = await multipartInit(origin, {
    name: 'exact-multipart.bin',
    assetId: 'exact-multipart',
    size: CAP,
  });
  assert.equal(exactMultipartSession.response.status, 200, JSON.stringify(exactMultipartSession.json));
  const exactMultipartId = String(exactMultipartSession.json.uploadId);
  const exactPart = await editorFetch(`${origin}/upload/multipart/part?uploadId=${exactMultipartId}&part=1`,
  {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream' },
    body: exactBytes,
  },);
  assert.equal(exactPart.status, 200, await exactPart.text());
  const exactComplete = await jsonResponse(await editorFetch(`${origin}/upload/multipart/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ uploadId: exactMultipartId }),
  }));
  assert.equal(exactComplete.bytes, CAP, 'multipart completion must not publish beyond the configured cap');
  assert.equal(exactComplete.contentHash, expectedContentHash, 'multipart response hashes assembled bytes');
  assert.equal((await stat(join(directory, 'exact-multipart.bin'))).size, CAP);

  for (const name of ['header-too-large.bin', 'chunked-too-large.bin']) {
    const hydrated = await editorFetch(`${origin}/upload/hydrate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    assert.equal(hydrated.status, 413, `${name}: ${await hydrated.text()}`);
    await assertMissing(join(directory, name), `${name} must not be published`);
    await assertMissing(join(directory, `.${name}.part`), `${name} must remove its hydration part`);
    assert.ok(deletedR2Keys.includes(`uploads/${name}`), `${name} must invoke bounded R2 cleanup`);
  }

  const exactHydrate = await jsonResponse(await editorFetch(`${origin}/upload/hydrate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'exact-boundary.bin' }),
  }));
  assert.equal(exactHydrate.bytes, CAP);
  assert.equal(await readFile(join(directory, 'exact-boundary.bin'), 'utf8'), '12345678');
  await assertMissing(
    join(directory, '.exact-boundary.bin.part'),
    'successful hydration must rename, not retain, its part file',
  );

  delete process.env.UPLOAD_MAX_BYTES;
  assert.equal(configuredUploadMaxBytes(), null);
  assert.equal(maxUploadBytes(), DEFAULT_UPLOAD_MAX_BYTES, 'unset policy keeps the finite 20 GiB default');
  assert.equal(directR2UploadAllowed(true), false, 'bounded policy always uses the authenticated proxy');
  const largeDeclaration = await multipartInit(origin, {
    name: 'declared-over-old-default.mov',
    size: DECLARED_LARGE_BYTES,
    partSize: 64 * 1024 ** 2,
  });
  assert.equal(largeDeclaration.response.status, 200, JSON.stringify(largeDeclaration.json));
  assert.equal(
    largeDeclaration.json.maxBytes,
    DEFAULT_UPLOAD_MAX_BYTES,
    'multipart reports the finite application cap',
  );
  assert.ok(Number(largeDeclaration.json.size) > OLD_DEFAULT_BYTES);
  await abortMultipart(origin, String(largeDeclaration.json.uploadId));

  assert.equal(basename(directory).startsWith('openchatcut-upload-routes-'), true);
} finally {
  await server?.close();
  (await import('../storage/sqlite-store.ts')).closeSqliteProjectStore();
  await rm(directory, { recursive: true, force: true });
  restoreEnv();
}

console.log('upload route verification passed');
