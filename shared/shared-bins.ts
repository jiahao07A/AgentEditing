import type { MediaAsset, MediaFolder } from '../src/editor/mediaTypes.js';

export interface Attribution {
  origin: string;
  author: string;
  license: string;
  checked: string;
  allowed: boolean;
  portable: boolean;
}

/** A shared selection requires explicit permission to distribute its bytes.
 * Old records can predate the portable flag. Ordinary local media has no selection. */
export function restrictedSelection(selection: Pick<Attribution, 'portable'> | undefined): boolean {
  return selection !== undefined && selection?.portable !== true;
}

export interface SharedSource {
  id: string;
  asset: MediaAsset;
  fps: number;
  // Assigned on the server. A source may be offline without losing its membership.
  stamp: string;
  reference: boolean;
}

export interface Select extends Attribution {
  id: string;
  source: string;
  folder?: string;
  name: string;
  tags: string;
  purpose: string;
  inSec: number;
  outSec: number;
  head: number;
  tail: number;
  archived?: boolean;
}

export interface SharedBins {
  revision: number;
  folders: MediaFolder[];
  sources: SharedSource[];
  selects: Select[];
}

export function emptyBins(): SharedBins {
  return { revision: 0, folders: [], sources: [], selects: [] };
}

export function licensed(s: Attribution) {
  return (
    s.allowed &&
    !!s.origin.trim() &&
    !!s.license.trim() &&
    /^\d{4}-\d{2}-\d{2}$/.test(s.checked) &&
    Number.isFinite(Date.parse(s.checked)) &&
    Date.parse(s.checked) <= Date.now()
  );
}

export function checkBins(bins: SharedBins) {
  if (
    !Number.isSafeInteger(bins.revision) ||
    bins.revision < 0 ||
    ![bins.folders, bins.sources, bins.selects].every(Array.isArray)
  )
    throw Error('目录版本无效');
  const ids = new Set<string>();
  for (const entry of [...bins.folders, ...bins.sources, ...bins.selects]) {
    if (typeof entry.id !== 'string' || !entry.id || ids.has(entry.id)) throw Error('目录编号重复');
    ids.add(entry.id);
  }
  const folders = new Map(bins.folders.map((f) => [f.id, f]));
  for (const f of bins.folders) {
    if (!f.name.trim() || f.name.includes('/')) throw Error('请填写有效的夹名');
    const seen = new Set([f.id]);
    let parent = f.parentId;
    while (parent) {
      if (!folders.has(parent) || seen.has(parent)) throw Error('无法移动到自己或下级目录');
      seen.add(parent);
      parent = folders.get(parent)?.parentId;
    }
  }
  const sources = new Map(bins.sources.map((s) => [s.id, s]));
  for (const { fps, asset } of bins.sources) {
    if (
      !Number.isFinite(fps) ||
      fps <= 0 ||
      !Number.isSafeInteger(asset.durationInFrames) ||
      asset.durationInFrames < 1 ||
      asset.importPending ||
      !['video', 'image', 'audio'].includes(asset.kind) ||
      !asset.src.startsWith('/media/uploads/')
    )
      throw Error('仅支持已导入的本地视频、图片或音频');
  }
  for (const s of bins.selects) {
    const source = sources.get(s.source);
    if (
      !source ||
      (s.folder && !folders.has(s.folder)) ||
      !s.name.trim() ||
      ![s.inSec, s.outSec, s.head, s.tail].every(Number.isFinite) ||
      s.head < 0 ||
      s.tail < 0 ||
      s.inSec < s.head ||
      s.outSec <= s.inSec ||
      s.outSec + s.tail > source.asset.durationInFrames / source.fps + 1e-7
    ) {
      throw Error('请检查精选名称、源入出点及前后余量');
    }
    if (
      ![s.origin, s.author, s.license, s.checked, s.tags, s.purpose].every((x) => typeof x === 'string') ||
      typeof s.allowed !== 'boolean' ||
      typeof s.portable !== 'boolean'
    )
      throw Error('请检查来源和许可');
  }
}

export function newSelect(source: SharedSource, folder?: string): Select {
  return {
    id: crypto.randomUUID(),
    source: source.id,
    folder,
    name: source.asset.name,
    inSec: 0,
    outSec: source.asset.durationInFrames / source.fps,
    head: 0,
    tail: 0,
    tags: '',
    purpose: '',
    origin: '',
    author: '',
    license: '',
    checked: '',
    allowed: false,
    portable: false,
  };
}

export function addSource(
  bins: SharedBins,
  input: MediaAsset,
  fps: number,
  folder?: string,
  range?: { inSec: number; outSec: number },
) {
  const {
    id,
    name,
    kind,
    src,
    durationInFrames,
    width,
    height,
    sourceContentHash,
    sourceRevision,
    sourceFilename,
    originalFilePath,
    sourceSize,
    sourceModifiedAt,
    sourceTimecode,
    importPending,
  } = input;
  const asset = {
    id,
    name,
    kind,
    src,
    durationInFrames,
    width,
    height,
    sourceContentHash,
    sourceRevision,
    sourceFilename,
    originalFilePath,
    sourceSize,
    sourceModifiedAt,
    sourceTimecode,
    importPending,
  };
  let source = bins.sources.find(
    (s) =>
      s.asset.kind === kind &&
      s.asset.src === src &&
      s.asset.sourceRevision === sourceRevision &&
      s.asset.sourceContentHash === sourceContentHash,
  );
  if (!source) {
    source = { id: crypto.randomUUID(), asset, fps, stamp: '', reference: false };
    bins.sources.push(source);
  }
  const next = { ...newSelect(source, folder), ...range };
  if (
    !bins.selects.some(
      (s) =>
        !s.archived &&
        s.folder === folder &&
        s.source === next.source &&
        s.inSec === next.inSec &&
        s.outSec === next.outSec,
    )
  )
    bins.selects.push(next);
}
