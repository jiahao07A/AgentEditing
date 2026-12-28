import type { MediaAsset } from '../editor/types';
import { createMediaSourceRevision } from '../editor/mediaSourceRevision';
import { normalizeMediaName } from './mediaImportConflict';
import type { MediaKind } from './mediaProbe';

export interface Row {
  file: File;
  path: string[];
  label: string;
  kind: MediaKind;
  key: string | symbol;
  selected: boolean;
  reservedName?: string;
  prepared?: File;
}

export function sourceKey(name: string, bytes?: number, time?: number, path?: string) {
  // Compare desktop sources without saving a copy's original absolute path.
  // This is only a prefilter, never the authoritative content hash.
  if (path) return createMediaSourceRevision({
    src: path.replaceAll('\\', '/'), sourceSize: bytes, sourceModifiedAt: time,
  });
  return JSON.stringify(['file', normalizeMediaName(name), bytes, time]);
}

export function assetSourceKey(asset: MediaAsset) {
  return asset.copySourceKey ?? sourceKey(asset.sourceFilename || asset.name, asset.sourceSize,
    asset.sourceModifiedAt, asset.originalFilePath);
}

export function createNameAllocator(assets: readonly Pick<MediaAsset, 'name'>[]) {
  const allocate = createFileNameAllocator(assets.map(asset => asset.name));
  return function reserveName(row: Pick<Row, 'file' | 'reservedName'>) {
    if (!row.reservedName) row.reservedName = allocate(row.file.name);
  };
}

/** Allocate final filenames within one import queue or export batch. */
export function createFileNameAllocator(
  existing: readonly string[] = [],
  format: (stem: string, suffix: string) => string = (stem, suffix) => stem + suffix,
) {
  const usedNames = new Set(existing.map(normalizeMediaName));
  const nextSuffix = new Map<string, number>();
  return function allocate(name: string): string {
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    name = format(stem, ext);
    let normalized = normalizeMediaName(name);
    if (usedNames.has(normalized)) {
      // Use the numbered form as the key: NFKC can turn a fullwidth dot into a period.
      const series = normalizeMediaName(format(stem, ' (2)' + ext));
      let i = nextSuffix.get(series) ?? 2;
      do {
        name = format(stem, ' (' + i++ + ')' + ext);
        normalized = normalizeMediaName(name);
      } while (usedNames.has(normalized));
      nextSuffix.set(series, i);
    }
    usedNames.add(normalized);
    return name;
  };
}

// Host deduplication can see a hash before video normalization succeeds.
// Equal bytes imply equal sizes. Release the next same-size file only on settlement.
export function schedule(queue: Row[], reserveName: ReturnType<typeof createNameAllocator>) {
  const sizes = new Map<number, { indices: number[]; cursor: number }>(),
    video: number[] = [],
    other: number[] = [];
  let v = 0,
    o = 0;
  function ready(index: number) {
    (queue[index].kind === 'video' ? video : other).push(index);
  }
  queue.forEach((row, index) => {
    reserveName(row);
    let group = sizes.get(row.file.size);
    if (!group) {
      group = { indices: [], cursor: 0 };
      sizes.set(row.file.size, group);
      ready(index);
    }
    group.indices.push(index);
  });
  return {
    take(canVideo: boolean) {
      if (canVideo && v < video.length && (o === other.length || video[v] < other[o])) return queue[video[v++]];
      if (o < other.length) return queue[other[o++]];
    },
    release(row: Row) {
      const group = sizes.get(row.file.size)!;
      if (++group.cursor < group.indices.length) ready(group.indices[group.cursor]);
    },
  };
}
