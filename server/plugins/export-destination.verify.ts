import assert from 'node:assert/strict';
import { link, mkdtemp, readdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { fitExportFilename } from '../../shared/file-name';
import { createExportDirectoryGrant, createExportFileGrant, resolveExportDirectoryGrant } from '../export-destinations';
import { mediaReferenceManifestPath, MEDIA_REFERENCE_DIRECTORY, registerMediaReference } from '../media-references';
import { handleExportDestinationPut as writeToExportDestination } from './export-destination';

function request(url: string, body: string): IncomingMessage {
  const stream = Readable.from([Buffer.from(body)]) as IncomingMessage;
  stream.method = 'PUT';
  stream.url = url;
  stream.headers = { 'content-length': String(Buffer.byteLength(body)) };
  return stream;
}

function streamingRequest(url: string): PassThrough & IncomingMessage {
  const stream = new PassThrough() as PassThrough & IncomingMessage;
  stream.method = 'PUT';
  stream.url = url;
  stream.headers = {};
  return stream;
}

function failedRequest(url: string): IncomingMessage {
  let emitted = false;
  const stream = new Readable({
    read() {
      if (emitted) return;
      emitted = true;
      this.push(Buffer.from('partial replacement'));
      this.destroy(new Error('simulated source failure'));
    },
  }) as IncomingMessage;
  stream.method = 'PUT';
  stream.url = url;
  stream.headers = {};
  return stream;
}

function sourceRequest(url: string, source: string): IncomingMessage {
  const stream = Readable.from([]) as IncomingMessage;
  stream.method = 'PUT';
  stream.url = url;
  stream.headers = { 'x-openchatcut-export-source': source };
  return stream;
}

function response(): ServerResponse {
  return {
    statusCode: 0,
    setHeader: () => undefined,
    end: () => undefined,
  } as unknown as ServerResponse;
}

const directory = await mkdtemp(join(tmpdir(), 'openchatcut-export-destination-'));
const referenceAlias = '87c736d2-dfe5-422b-be0b-5c22819830b0.mp4';
const handleExportDestinationPut = (
  req: IncomingMessage, res: ServerResponse, resolveSource: (name: string) => string | null = () => null,
) => writeToExportDestination(req, res, resolveSource, () => [directory]);
try {
  const grant = createExportDirectoryGrant(directory);
  assert.match(grant.grantId, /^[A-Za-z0-9_-]{32,128}$/);
  await handleExportDestinationPut(request(`/${grant.grantId}/clip.mp4`, 'first'), response());
  assert.equal(await readFile(join(directory, 'clip.mp4'), 'utf8'), 'first');
  await assert.rejects(
    () => handleExportDestinationPut(request(`/${grant.grantId}/clip.mp4`, 'replacement'), response()),
    { code: 'export_target_exists' },
  );
  assert.equal(await readFile(join(directory, 'clip.mp4'), 'utf8'), 'first');
  await link(join(directory, 'clip.mp4'), join(directory, 'original-alias.mp4'));
  await assert.rejects(
    () => handleExportDestinationPut(request(`/${grant.grantId}/original-alias.mp4`, 'replacement'), response()),
    { code: 'export_target_exists' },
  );
  assert.equal(await readFile(join(directory, 'original-alias.mp4'), 'utf8'), 'first');
  const explicitPath = join(directory, 'explicit.mp4');
  await writeFile(explicitPath, 'previous export');
  const selected = await createExportFileGrant(directory, 'explicit.mp4');
  assert.equal(resolveExportDirectoryGrant(selected.grantId), null, 'file authorization cannot authorize a handoff directory');
  await assert.rejects(
    () => handleExportDestinationPut(request(`/${selected.grantId}/other.mp4`, 'other'), response()),
    /does not match the selected filename/,
  );
  const selectedRoute = `/${selected.grantId}/explicit.mp4`;
  await handleExportDestinationPut(request(selectedRoute, 'confirmed replacement'), response(), () => null);
  assert.equal(await readFile(explicitPath, 'utf8'), 'confirmed replacement');
  await assert.rejects(
    () => handleExportDestinationPut(request(selectedRoute, 'unexpected second replacement'), response(), () => null),
    { code: 'export_target_exists' },
  );
  const originalGrant = await createExportFileGrant(directory, 'explicit.mp4');
  await assert.rejects(
    () => handleExportDestinationPut(request(`/${originalGrant.grantId}/explicit.mp4`, 'original overwrite'), response(), () => explicitPath),
    { code: 'export_target_exists' },
  );
  const multiLink = await createExportFileGrant(directory, 'original-alias.mp4');
  await assert.rejects(
    () => handleExportDestinationPut(request(`/${multiLink.grantId}/original-alias.mp4`, 'alias overwrite'), response(), () => null),
    { code: 'export_target_exists' },
  );
  const newSelected = await createExportFileGrant(directory, 'new-selected.mp4');
  await writeFile(join(directory, 'new-selected.mp4'), 'created after selection');
  await assert.rejects(
    () => handleExportDestinationPut(request(`/${newSelected.grantId}/new-selected.mp4`, 'unsafe replacement'), response(), () => null),
    { code: 'export_target_exists' },
  );
  const changed = await createExportFileGrant(directory, 'explicit.mp4');
  await writeFile(explicitPath, 'changed since selection');
  await assert.rejects(
    () => handleExportDestinationPut(request(`/${changed.grantId}/explicit.mp4`, 'unsafe replacement'), response(), () => null),
    { code: 'export_target_exists' },
  );
  assert.equal(await readFile(explicitPath, 'utf8'), 'changed since selection');
  const originalFilename = '采访.mp4';
  const originalPath = join(directory, originalFilename);
  await writeFile(originalPath, 'original interview');
  await registerMediaReference(directory, referenceAlias, originalPath);
  const aliasedOriginal = await createExportFileGrant(directory, originalFilename);
  await assert.rejects(
    () => handleExportDestinationPut(
      request(`/${aliasedOriginal.grantId}/${encodeURIComponent(originalFilename)}`, 'overwrite original'),
      response(), (name) => name === referenceAlias ? originalPath : null,
    ),
    { code: 'export_target_exists' },
  );
  assert.equal(await readFile(originalPath, 'utf8'), 'original interview');
  const unrelated = await createExportFileGrant(directory, 'explicit.mp4');
  await handleExportDestinationPut(request(`/${unrelated.grantId}/explicit.mp4`, 'updated unrelated export'), response());
  assert.equal(await readFile(explicitPath, 'utf8'), 'updated unrelated export');
  const lateRoute = `/${grant.grantId}/late.mp4`;
  const late = streamingRequest(lateRoute);
  const lateWrite = handleExportDestinationPut(late, response());
  await writeFile(join(directory, 'late.mp4'), 'created during export');
  late.end('export cannot replace this');
  await assert.rejects(lateWrite, { code: 'export_target_exists' });
  assert.equal(await readFile(join(directory, 'late.mp4'), 'utf8'), 'created during export');
  await assert.rejects(
    () => handleExportDestinationPut(request(`/${grant.grantId}/..%2Fevil.mp4`, 'bad'), response()),
    /invalid export filename/,
  );
  const longStem = '动'.repeat(78);
  const writeMov = (filename: string, body: string) => handleExportDestinationPut(
    request(`/${grant.grantId}/${encodeURIComponent(filename)}`, body), response(),
  );
  await assert.rejects(() => writeMov(longStem + ' (2).mov', 'oversize'), /invalid export filename/);
  const originalMov = fitExportFilename(longStem, '.mov');
  const numberedMov = fitExportFilename(longStem, ' (2).mov');
  await writeMov(originalMov, 'first frame window');
  await writeMov(numberedMov, 'second frame window');
  assert.equal(await readFile(join(directory, originalMov), 'utf8'), 'first frame window');
  assert.equal(await readFile(join(directory, numberedMov), 'utf8'), 'second frame window');
  const route = `/${grant.grantId}/leased.mp4`;
  const held = streamingRequest(route);
  const first = handleExportDestinationPut(held, response());
  await assert.rejects(
    () => handleExportDestinationPut(request(route, 'racer'), response()),
    /already being written/,
    'the same canonical target must have one writer',
  );
  held.end('leased winner');
  await first;
  const leasedTarget = join(directory, 'leased.mp4');
  assert.equal(await readFile(leasedTarget, 'utf8'), 'leased winner');

  await assert.rejects(
    () => handleExportDestinationPut(failedRequest(route), response()),
    /simulated source failure/,
  );
  assert.equal(
    await readFile(leasedTarget, 'utf8'),
    'leased winner',
    'a failed partial write must never replace the previous target',
  );
  await unlink(leasedTarget);
  await handleExportDestinationPut(request(route, 'after failure'), response());
  assert.equal(
    await readFile(leasedTarget, 'utf8'),
    'after failure',
    'failure must release the target lease',
  );
  await assert.rejects(
    () => handleExportDestinationPut(request(route, ''), response()),
    (error) => error instanceof Error
      && 'code' in error
      && error.code === 'export_output_empty'
      && error.message === 'export file is empty',
  );
  assert.equal(
    await readFile(leasedTarget, 'utf8'),
    'after failure',
    'an empty request must not replace the previous target',
  );
  const source = join(directory, 'source.mp4');
  const localizedName = '狗零食嘎嘎棒mini.mp4';
  await writeFile(source, 'server-side export copy');
  await handleExportDestinationPut(
    sourceRequest(`/${grant.grantId}/${encodeURIComponent(localizedName)}`, '/media/uploads/source.mp4'),
    response(),
    (name) => name === 'source.mp4' ? source : null,
  );
  assert.equal(await readFile(join(directory, localizedName), 'utf8'), 'server-side export copy');
  const emptySource = join(directory, 'empty-source.mp4');
  await writeFile(emptySource, '');
  await assert.rejects(
    () => handleExportDestinationPut(
      sourceRequest(`/${grant.grantId}/empty.mp4`, '/media/uploads/empty-source.mp4'),
      response(),
      (name) => name === 'empty-source.mp4' ? emptySource : null,
    ),
    /export file is empty/,
  );
  await assert.rejects(
    () => handleExportDestinationPut(
      sourceRequest(`/${grant.grantId}/missing.mp4`, '/media/uploads/missing.mp4'),
      response(),
      () => null,
    ),
    /export source is unavailable/,
  );
  console.log('export destination server verification passed');
} finally {
  await unlink(mediaReferenceManifestPath(directory, referenceAlias)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  await rmdir(join(directory, MEDIA_REFERENCE_DIRECTORY)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  for (const filename of await readdir(directory)) await unlink(join(directory, filename));
  await rmdir(directory);
}
