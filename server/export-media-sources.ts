// Resolve timeline sources to the files an NLE should link, and where each
// file's own timeline starts, for one FCPXML export. `<mediaDir>/<name>` is
// only right for managed copies: an in-place reference (desktop file/folder/
// watched-folder/agent-path import) has no file there, just
// .references/<name>.json pointing at the user's original.
import type { ExportMediaProbe } from './media-timecode.ts';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ExportMediaSource,
  ExportMediaSourceMap,
} from '../shared/export-media-sources.ts';
import { isSafeUploadName, uploadNameOfSource, uploadReadDirs } from './media-dir.ts';
import { derivedMediaSuffix, possibleMediaOriginal } from '../shared/derived-media.ts';
import {
  MEDIA_REFERENCE_DIRECTORY,
  recordedMediaReferenceSource,
  resolveMediaReference,
} from './media-references.ts';

export { derivedMediaSuffix } from '../shared/derived-media.ts';

type ReferenceListing = (directory: string) => readonly string[];

/** Reference names recorded in one upload directory, read once per export. */
function cachedReferenceListing(): ReferenceListing {
  const cache = new Map<string, readonly string[]>();
  return (directory) => {
    const cached = cache.get(directory);
    if (cached) return cached;
    let entries: string[] = [];
    try {
      entries = readdirSync(join(directory, MEDIA_REFERENCE_DIRECTORY));
    } catch {
      // No references in this directory.
    }
    const names = entries
      .filter((entry) => entry.endsWith('.json'))
      .map((entry) => entry.slice(0, -'.json'.length))
      .filter((name) => isSafeUploadName(name));
    cache.set(directory, names);
    return names;
  };
}

/** Current location of a reference's source, else where it was recorded (offline). */
function referenceSource(directory: string, name: string): string | null {
  return resolveMediaReference(directory, name) ?? recordedMediaReferenceSource(directory, name);
}

/** The original behind a derived working copy, when its local owner is unambiguous. */
function derivedOriginal(
  name: string,
  directory: string,
  listing: ReferenceListing,
): string | null {
  const suffix = derivedMediaSuffix(name);
  if (!suffix) return null;
  const references = listing(directory).filter(reference => possibleMediaOriginal(name, reference));
  const owners = new Map(references.map(reference => [reference, referenceSource(directory, reference)]));
  // Copied directory imports use a generated UUID for both files. Check that
  // complete stem in this directory and reject conflicting extensions.
  if (/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(name.slice(0, -suffix.length))) {
    let files: string[];
    try { files = readdirSync(directory); } catch { return null; }
    for (const file of files) {
      if (!possibleMediaOriginal(name, file)) continue;
      const path = join(directory, file);
      try { if (!statSync(path).isFile()) continue; } catch { return null; }
      if (owners.has(file) && owners.get(file) !== path) return null;
      owners.set(file, path);
    }
  }
  return owners.size === 1 ? owners.values().next().value ?? null : null;
}

/** Where one `/media/uploads/<name>` source lives on disk, in upload read order. */
export function resolveExportMediaSource(
  source: string,
  directories: readonly string[],
  listing: ReferenceListing = cachedReferenceListing(),
): ExportMediaSource | null {
  const name = uploadNameOfSource(source);
  if (!name) return null;
  for (const directory of directories) {
    const local = join(directory, name);
    if (existsSync(local)) {
      const originalPath = derivedOriginal(name, directory, listing);
      return originalPath ? { path: local, originalPath } : { path: local };
    }
    const referenced = resolveMediaReference(directory, name);
    if (referenced) return { path: referenced, originalPath: referenced };
  }
  // A reference whose source moved still names the original, which an NLE
  // can offer to relink; the upload name itself never existed as a file.
  for (const directory of directories) {
    const recorded = recordedMediaReferenceSource(directory, name);
    if (recorded) return { path: recorded, originalPath: recorded };
  }
  return null;
}

type MediaProbe = (path: string) => Promise<ExportMediaProbe>;
type RequestProbe = (path: string) => Promise<ExportMediaProbe | undefined>;

const PROBE_CONCURRENCY = 4;
/** Past this, remaining files export without a start rather than stall the export. */
const PROBE_BUDGET_MS = 20_000;

/** One probe per file per request, a few at a time, within the request's budget. */
function requestProbe(probe: MediaProbe): RequestProbe {
  const cache = new Map<string, Promise<ExportMediaProbe | undefined>>();
  const waiting: Array<() => void> = [];
  const deadline = Date.now() + PROBE_BUDGET_MS;
  let active = 0;
  const acquire = async (): Promise<void> => {
    if (active < PROBE_CONCURRENCY) {
      active += 1;
      return;
    }
    // release() hands its slot straight to the next waiter.
    await new Promise<void>((resolve) => waiting.push(resolve));
  };
  const release = (): void => {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  };
  const run = async (path: string): Promise<ExportMediaProbe | undefined> => {
    await acquire();
    try {
      return Date.now() > deadline ? undefined : await probe(path);
    } catch {
      return undefined;
    } finally {
      release();
    }
  };
  return (path) => {
    const cached = cache.get(path);
    if (cached) return cached;
    const pending = run(path);
    cache.set(path, pending);
    return pending;
  };
}

/**
 * Attach embedded starts. The original's own start when it can be read; an
 * offline or unreadable original is described by its working copy, because
 * normalization and plain copies keep the timecode track.
 */
async function withProbe(location: ExportMediaSource, probe: RequestProbe): Promise<ExportMediaSource> {
  const { path, originalPath } = location;
  const [working, original] = await Promise.all([
    path && existsSync(path) ? probe(path) : undefined,
    originalPath && originalPath !== path && existsSync(originalPath) ? probe(originalPath) : undefined,
  ]);
  const primary = originalPath && originalPath !== path ? original : working;
  const pathStart = working?.start;
  const originalStart = primary === undefined ? pathStart : primary.start;
  return {
    ...location,
    ...(primary?.streams ? { streams: primary.streams } : {}),
    ...(!primary || primary.unverified ? { unverified: true } : {}),
    ...(pathStart ? { pathStart } : {}),
    ...(originalPath && originalStart ? { originalStart } : {}),
  };
}

/** Resolve every distinct source and its start; unresolvable ones are left out. */
export async function resolveExportMediaSources(
  sources: readonly string[],
  probe: MediaProbe,
  directories: readonly string[] = uploadReadDirs(),
): Promise<ExportMediaSourceMap> {
  const listing = cachedReferenceListing();
  const probeOnce = requestProbe(probe);
  const located = [...new Set(sources)].flatMap((source) => {
    const location = resolveExportMediaSource(source, directories, listing);
    return location ? [[source, location] as const] : [];
  });
  return Object.fromEntries(await Promise.all(located.map(
    async ([source, location]) => [source, await withProbe(location, probeOnce)] as const,
  )));
}
