import { folderScope } from '../../editor/mediaFolderDeletion';
import { sourceRevisionOf } from '../../editor/mediaSourceRevision';
import type { MediaAsset, MediaFolder } from '../../editor/types';
import { readSamplingConfig } from './samplingConfig';
import { rankSemanticMatches } from './vectorSearch';
import type { SemanticMatch, SemanticVectorRecord } from './types';

export interface SearchScope {
  folders: MediaFolder[];
  fps: number;
  usedAssetIds: ReadonlySet<string>;
  selected?: ReadonlySet<string>;
  currentFolderId?: string;
  type?: string;
  favoritesOnly?: boolean;
}

export interface SearchFilters {
  mode?: 'visual' | 'spoken' | 'mixed';
  range?: 'project' | 'folder' | 'tree' | 'selected';
  orientation?: string;
  unused?: boolean;
  minSeconds?: number;
}

export function scopedAssets(assets: MediaAsset[], scope: SearchScope, filters: SearchFilters) {
  const { currentFolderId: folder, selected, usedAssetIds, folders, type, favoritesOnly } = scope;
  const tree = filters.range === 'tree' && folder
    ? new Set(folderScope(folder, folders, assets, usedAssetIds).assetIds) : null;
  return assets.filter(a => {
    if (filters.range === 'selected' && !selected?.has(a.id)) return false;
    if (filters.range === 'folder' && a.folderId !== folder) return false;
    if (tree && !tree.has(a.id)) return false;
    if (type && type !== 'all' && type !== a.kind) return false;
    if ((favoritesOnly && !a.favorite) || (filters.unused && usedAssetIds.has(a.id))) return false;
    if (!filters.orientation || filters.orientation === 'all') return true;
    if (!a.width || !a.height) return false;
    return (a.width === a.height ? 'square' : a.width > a.height ? 'wide' : 'tall') === filters.orientation;
  });
}

export function visualSegments(records: SemanticVectorRecord[], vector: ArrayLike<number>,
  assets: MediaAsset[], fps: number, minSeconds = 0, limit?: number, config = readSamplingConfig()) {
  const byId = new Map(assets.map(a => [a.id, a]));
  const revisions = new Map(assets.map(a => [a.id, sourceRevisionOf(a)]));
  const fresh = records.filter(r => revisions.has(r.assetId) && revisions.get(r.assetId) === r.sourceRevision);
  const ranked = rankSemanticMatches(fresh, vector, limit, true);
  const candidates: SemanticMatch[] = [];
  for (const match of ranked) {
    const asset = byId.get(match.assetId)!;
    const duration = asset.durationInFrames / (fps || 30);
    const t = match.sampleTime;
    if (!(t >= 0 && t < duration && match.score > 0 && match.score >= config.minimumScore)) continue;
    const estimated = match.sceneStart == null || match.sceneEnd == null;
    const radius = Math.max(2, minSeconds / 2);
    const left = Math.max(0, match.sceneStart ?? 0);
    const right = Math.min(duration, match.sceneEnd ?? duration);
    if (right - left < minSeconds || t < left || t >= right) continue;
    const start = Math.max(left, Math.min(t - radius, right - radius * 2));
    const end = Math.min(right, start + radius * 2);
    candidates.push({ ...match, start, end, estimated });
  }
  const floor = (candidates[0]?.score ?? 0) * config.relativeFloor;
  const hits: SemanticMatch[] = [];
  const max = Math.max(1, Math.min(100, limit ?? config.resultLimit));
  const ordered = candidates.filter(h => h.score >= floor)
    .sort((a, b) => a.assetId.localeCompare(b.assetId) || a.start! - b.start!);
  for (const hit of ordered) {
    const last = hits.at(-1);
    if (last && last.assetId === hit.assetId && last.sceneId === hit.sceneId && last.end! >= hit.start!) {
      const best = last.score >= hit.score ? last : hit;
      hits[hits.length - 1] = { ...best, start: last.start, end: Math.max(last.end!, hit.end!) };
    } else hits.push(hit);
  }
  return hits.sort((a, b) => b.score - a.score || a.start! - b.start! || a.assetId.localeCompare(b.assetId))
    .slice(0, max).map((hit, i) => ({ ...hit, rank: i + 1 }));
}
