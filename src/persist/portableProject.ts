import type { MediaAsset, ProjectDoc, TimelineItem } from '../editor/types';
import { mediaAddressKey } from '../editor/mediaRelinkIdentity';
import { normalizeSha256Hash } from '../../shared/content-hash';
import type { StoredProposalRecord } from './proposalStore';
import { restrictedSelection } from '../../shared/shared-bins';

/** Include immutable multicam snapshots so a later switch can restore their media. */
export function* timelineMediaItems(doc: ProjectDoc): IterableIterator<TimelineItem> {
  for (const timeline of doc.timelines) {
    yield* timeline.items;
    for (const group of timeline.multicamGroups ?? []) {
      for (const angle of group.angles) yield angle.source;
    }
  }
}

/** Upload paths referenced by the pool, live placements or persistent angles, in first-use order. */
export function collectUploadSrcs(doc: ProjectDoc): string[] {
  const seen = new Set<string>();
  const add = (path: string | null | undefined) => {
    if (path?.startsWith('/media/uploads/')) seen.add(path);
  };
  for (const asset of doc.assets) add(asset.src);
  for (const item of timelineMediaItems(doc)) {
    add(item.src);
    add(item.denoisedSrc);
  }
  return [...seen];
}

export function rollbackMediaWasCarried(doc: ProjectDoc, replacements: ReadonlyMap<string, string>): boolean {
  const restricted = new Set(Array.from(restrictedSources(doc).keys(), mediaAddressKey));
  return collectUploadSrcs(doc).every(src => replacements.has(src) && !restricted.has(mediaAddressKey(src)));
}

/** A single restriction is sufficient even if several clips share a master. */
export function restrictedSources(doc: ProjectDoc, proposal?: StoredProposalRecord, history: readonly ProjectDoc[] = []) {
  const restricted = new Map<string, string>();
  const derived = new Map<string, Set<string>>();
  const itemSources = new Map<string, Set<string>>();
  const pendingDenoise: { id: string; path: string }[] = [];
  const link = (map: Map<string, Set<string>>, key: string, value: string) => {
    const paths = map.get(key) ?? new Set<string>();
    paths.add(value);
    map.set(key, paths);
  };
  const inspect = (record: Record<string, unknown>) => {
    const media = record as Partial<TimelineItem & ProjectDoc['assets'][number]>;
    const path = typeof media.denoisedSrc === 'string' ? media.denoisedSrc : undefined;
    if (record.type === 'setItemDenoise' && typeof media.id === 'string' && path) {
      pendingDenoise.push({ id: media.id, path });
    }
    if (typeof media.src !== 'string' || !media.src) return false;
    const key = mediaAddressKey(media.src);
    if ((media.sharedSource && media.sharedSource.selection?.portable !== true) || restrictedSelection(media.sharedSelect)) {
      restricted.set(media.src, media.name ?? media.src);
    }
    if (typeof media.id === 'string' && typeof media.track === 'string') link(itemSources, media.id, key);
    if (path) link(derived, key, path);
    return false;
  };
  for (const snapshot of [doc, ...history]) {
    for (const asset of snapshot.assets) inspect({ ...asset });
    for (const clip of timelineMediaItems(snapshot)) inspect({ ...clip });
  }
  // A proposal can retain its own base, result, application and nested action
  // snapshots after the live project has stopped referencing the source.
  if (proposal) visitObjects(proposal, inspect);
  for (const { id, path } of pendingDenoise) {
    const owners = itemSources.get(id);
    if (!owners && restricted.size) throw Error('请先应用或拒绝无法核对原片许可的草案，再导出可携带工程');
    for (const key of owners ?? []) link(derived, key, path);
  }
  // A restricted master can be used under multiple aliases. Its isolated audio
  // must be excluded regardless of which placement carries the license snapshot.
  for (const [src, name] of restricted) {
    for (const path of derived.get(mediaAddressKey(src)) ?? []) {
      if (!restricted.has(path)) restricted.set(path, name);
    }
  }
  return restricted;
}

/** A detached selection cannot trust the current file at the old URL. */
export function addDetachedMediaPins(
  snapshots: readonly ProjectDoc[],
  proposal: StoredProposalRecord | undefined,
  pins: Map<string, string | undefined>,
  proposalAssets: readonly MediaAsset[] = [],
): void {
  const inspect = (record: Partial<TimelineItem>, pool: ReadonlyMap<string, MediaAsset>) => {
    if ((!record.sharedSelect && !record.sourceAssetDetached) || !record.src) return false;
    const key = mediaAddressKey(record.src);
    const revision = record.sourceRevision;
    const hash = normalizeSha256Hash(record.sourceContentHash)
      ?? (typeof revision === 'string' && revision.startsWith('source-sha256-')
        ? normalizeSha256Hash(revision.slice('source-sha256-'.length)) : undefined);
    const asset = record.sourceAssetId && pool.get(record.sourceAssetId);
    // A linked proxy is verified against its transfer hash, not the master's original bytes.
    if (!record.sourceAssetDetached && asset && asset.sharedSource && mediaAddressKey(asset.src) === key
        && (!hash || !asset.sourceContentHash || normalizeSha256Hash(asset.sourceContentHash) === hash)) return false;
    pins.set(key, pins.has(key) && pins.get(key) !== hash ? undefined : hash);
    return false;
  };
  for (const snapshot of snapshots) {
    const pool = new Map(snapshot.assets.map(asset => [asset.id, asset]));
    for (const item of timelineMediaItems(snapshot)) inspect(item, pool);
  }
  if (proposal) {
    const pool = new Map(proposalAssets.map(asset => [asset.id, asset]));
    visitObjects(proposal, record => typeof record.src === 'string' && inspect(record, pool));
  }
}

function visitObjects(value: unknown, visit: (record: Record<string, unknown>) => boolean): boolean {
  if (!value || typeof value !== 'object') return false;
  const seen = new WeakSet<object>();
  const stack: object[] = [value];
  let matched = false;
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (seen.has(current)) continue;
    seen.add(current);
    if (Array.isArray(current)) {
      for (const child of current) {
        if (child && typeof child === 'object') stack.push(child);
      }
      continue;
    }
    const record = current as Record<string, unknown>;
    matched = visit(record) || matched;
    for (const child of Object.values(record)) {
      if (child && typeof child === 'object') stack.push(child);
    }
  }
  return matched;
}

/** True when a ProjectDoc still carries desktop-only source paths. */
export function projectDocHasOriginalFilePath(doc: ProjectDoc): boolean {
  return visitObjects(doc, (record) => Object.hasOwn(record, 'originalFilePath'));
}

/** Deep-copy a ProjectDoc for a portable boundary without exposing desktop source paths. */
export function sanitizePortableProjectDoc(doc: ProjectDoc): ProjectDoc {
  const portable = structuredClone(doc);
  visitObjects(portable, (record) => {
    if (!Object.hasOwn(record, 'originalFilePath')) return false;
    delete record.originalFilePath;
    return true;
  });
  return portable;
}
