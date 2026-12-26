import { stat } from 'node:fs/promises';
import { basename, win32 } from 'node:path';
import { probeExportMedia, type ExportMediaProbe } from '../media-timecode.ts';
import { resolveExportMediaSources } from '../export-media-sources.ts';
import type { TimelineState } from '../../src/editor/types.ts';
import type { HandoffManifest } from '../../shared/resolve-handoff.ts';

type Link = HandoffManifest['links'][number];

// Reuse the preflight probe during export only while the actual file is unchanged.
// This is a freshness check, not a digest of potentially very large camera files.
const recent = new Map<string, { stamp: string; probe: ExportMediaProbe }>();

async function fileStamp(path: string) {
  const file = await stat(path, { bigint: true });
  if (!file.isFile()) throw new Error('素材不是文件');
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join('/');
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
  const originals = new Map(state.assets?.map(asset => [asset.src, asset.originalFilePath]));
  const unresolved = state.items.filter(item => {
    if (!item.src) return false;
    const source = mediaSources[item.src];
    if (!source?.path || source.unverified) return true;
    if (item.kind === 'audio' && !source.streams?.audio) return true;
    if (item.kind !== 'audio' && source.streams && !source.streams.video) return true;
    if (source.originalPath) return false;
    // A project-supplied path is a hint, never authority to read a different file.
    const working = win32.normalize(source.path).toLowerCase();
    return [item.originalFilePath, originals.get(item.src)].some(value =>
      value && (typeof value !== 'string' || win32.normalize(value).toLowerCase() !== working));
  });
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
