import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { probeExportMedia, type ExportMediaProbe } from '../media-timecode.ts';
import { normalizeSha256Hash } from '../../shared/content-hash.ts';
import { sha256File } from '../../shared/node-content-hash.ts';
import { timelineItemAssetId } from '../../src/editor/mediaAssetUsage.ts';
import { sameOriginalMediaPath } from '../../src/export/fcpxmlMedia.ts';
import { resolveExportMediaSources } from '../export-media-sources.ts';
import { readNormalizedUploadSourceHashes } from '../media-normalization-cache.ts';
import type { TimelineItem, TimelineState } from '../../src/editor/types.ts';
import type { HandoffManifest } from '../../shared/resolve-handoff.ts';

type Link = HandoffManifest['links'][number];

// Reuse probe results and any verified master digest while the file stamp matches.
const recent = new Map<string, { stamp: string; probe: ExportMediaProbe; digest?: string }>();

function masterHash(source: { sourceContentHash?: string; sourceRevision?: string }) {
  const revision = source.sourceRevision;
  return normalizeSha256Hash(source.sourceContentHash)
    ?? (typeof revision === 'string' && revision.startsWith('source-sha256-')
      ? normalizeSha256Hash(revision.slice('source-sha256-'.length)) : undefined);
}

async function fileStamp(path: string) {
  const file = await stat(path, { bigint: true });
  if (!file.isFile()) throw new Error('素材不是文件');
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join('/');
}

async function readMasterHash(path: string, stamp: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const cached = recent.get(path);
  if (cached?.stamp === stamp && cached.digest) return cached.digest;
  try {
    const digest = await sha256File(path, file => createReadStream(file, { signal }));
    if (await fileStamp(path) !== stamp) return undefined;
    if (cached?.stamp === stamp) cached.digest = digest;
    return digest;
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

export async function linkedMedia(state: TimelineState, uploads: string[] | undefined, signal: AbortSignal) {
  const sources = state.items.flatMap(item => item.src ? [item.src] : []);
  const stamps = new Map<string, string>();
  const mediaSources = { ...await resolveExportMediaSources(sources, async path => {
    signal.throwIfAborted();
    const stamp = await fileStamp(path);
    stamps.set(path, stamp);
    const cached = recent.get(path);
    if (cached?.stamp === stamp) return cached.probe;
    const probe = await probeExportMedia(path, signal);
    signal.throwIfAborted();
    if (!probe.unverified) {
      if (recent.size >= 512) recent.delete(recent.keys().next().value!);
      recent.set(path, { stamp, probe });
    }
    return probe;
  }, uploads) };
  signal.throwIfAborted();
  // Only hash server-resolved masters, after the time-limited probe queue drains.
  // Clips and aliases may share a file, but each can carry a different snapshot.
  const digests = new Map<string, string | undefined>();
  const normalizedSources = new Map<string, string[]>();
  const assets = state.assets ?? [];
  const byId = new Map(assets.map(asset => [asset.id, asset]));
  const unresolved: TimelineItem[] = [];
  for (const item of state.items) {
    if (!item.src) continue;
    const source = mediaSources[item.src];
    if (!source?.path || source.unverified
      || (item.kind === 'audio' ? !source.streams?.audio : source.streams && !source.streams.video)) {
      unresolved.push(item);
      continue;
    }
    const assetId = timelineItemAssetId(item, assets);
    const matchedAsset = assetId ? byId.get(assetId) : undefined;
    const asset = matchedAsset?.src === item.src ? matchedAsset : undefined;
    const path = source.originalPath ?? source.path;
    // A project-supplied path cannot authorize reading another file. A
    // server reference may repair a legacy hint, but cannot replace a known
    // clip master that conflicts with the server's URL lookup.
    if ((!source.originalPath || item.sourceAssetId || item.sourceAssetDetached)
        && [item.originalFilePath, asset?.originalFilePath].some(value =>
          value && (typeof value !== 'string' || !sameOriginalMediaPath(value, path)))) {
      unresolved.push(item);
      continue;
    }
    const masters = [masterHash(item), asset && masterHash(asset)].filter(hash => hash !== undefined);
    if (masters.length === 0) continue;
    if (!digests.has(path)) {
      const stamp = stamps.get(path);
      digests.set(path, stamp ? await readMasterHash(path, stamp, signal) : undefined);
    }
    const digest = digests.get(path);
    if (digest && masters.every(hash => hash === digest)) continue;
    // A managed upload may have been overwritten by our compatibility transcode.
    // Accept its recorded master only if the current bytes match that output.
    if (!source.originalPath && digest) {
      if (!normalizedSources.has(path)) {
        normalizedSources.set(path, await readNormalizedUploadSourceHashes(path, digest, signal));
      }
      const sourceHashes = normalizedSources.get(path) ?? [];
      if (masters.every(hash => hash === digest || sourceHashes.includes(hash))) continue;
    }
    unresolved.push(item);
  }
  signal.throwIfAborted();
  const links = new Map<string, Link>();
  for (const [src, source] of Object.entries(mediaSources)) {
    const path = source.originalPath ?? source.path;
    if (!path || source.unverified) continue;
    const stamp = stamps.get(path);
    if (!stamp) throw new Error('未能核对原片 ' + basename(path));
    links.set(path, { path, stamp });
    // Native import may only reference a file resolved and probed by the server.
    // Never substitute an unverified originalFilePath from a timeline or asset.
    if (!source.originalPath) mediaSources[src] = { ...source, originalPath: path, originalStart: source.pathStart };
  }
  return { mediaSources, links: [...links.values()], unresolved };
}

export async function checkLinkedMedia(links: Link[], signal?: AbortSignal) {
  for (const { path, stamp } of links) {
    signal?.throwIfAborted();
    if (await fileStamp(path).catch(() => null) !== stamp) {
      throw new Error('原片已移走或发生变化，请重新链接并导出：' + basename(path));
    }
  }
}
