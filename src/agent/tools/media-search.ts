import { LARGE_SCOPE_PREFIX } from '../../../shared/vector-inference-contract';
import { activeSemanticScope, indexRevision, resolveSemanticScope } from '../../media/semantic-search/semanticSelection';
import type { AgentContext } from '../context';
import { SemanticClient } from '../../media/semantic-search/semanticClient';
import { loadWithFallback } from '../../media/semantic-search/semanticOperations';
import { scopedAssets, visualSegments } from '../../media/semantic-search/segmentQuery';
import { usedMediaAssetIds } from '../../editor/mediaAssetUsage';
import { readSamplingConfig } from '../../media/semantic-search/samplingConfig';
import { readFreshVectors } from '../../media/semantic-search/vectorStore';
import {
  buildMediaSearchResult,
  spokenMediaSearchHits,
  visualMediaSearchHits,
} from '../../media/searchMedia';
import type { VisualMediaSearchHit } from '../../media/searchMedia';
import { isSemanticMedia } from '../../media/semantic-search/mediaFrames';
import { MAX_SEMANTIC_QUERY_LENGTH } from '../../media/semantic-search/types';

interface SearchMediaArgs {
  query?: unknown;
  modalities?: unknown;
  limit?: unknown;
  assetIds?: string[];
  folderId?: string;
  recursive?: boolean;
  type?: string;
  favoritesOnly?: boolean;
  unused?: boolean;
  orientation?: string;
  minSeconds?: number;
}

export async function execSearchMedia(args: SearchMediaArgs, ctx: AgentContext): Promise<unknown> {
  const query = String(args.query ?? '').trim();
  if (!query) return { error: 'search_media requires query' };
  if (query.length > MAX_SEMANTIC_QUERY_LENGTH) {
    return { error: `search_media query exceeds ${MAX_SEMANTIC_QUERY_LENGTH} characters` };
  }
  const requested = Array.isArray(args.modalities)
    ? new Set(args.modalities.map(String))
    : new Set(['visual', 'spoken']);
  const invalid = [...requested].filter((value) => value !== 'visual' && value !== 'spoken');
  if (invalid.length) return { error: `unsupported modalities: ${invalid.join(', ')}` };
  const limit = Number.isFinite(Number(args.limit))
    ? Math.max(1, Math.min(100, Math.round(Number(args.limit))))
    : readSamplingConfig().resultLimit;
  const doc = ctx.getDoc();
  const fps = ctx.getState().fps;
  if (args.assetIds !== undefined && (!Array.isArray(args.assetIds) || args.folderId !== undefined)) {
    return { error: 'Use either assetIds array or folderId' };
  }
  const assets = scopedAssets(doc.assets, {
    fps, folders: doc.mediaFolders, usedAssetIds: usedMediaAssetIds(doc),
    currentFolderId: args.folderId || undefined, selected: new Set(args.assetIds),
    type: args.type, favoritesOnly: args.favoritesOnly,
  }, {
    range: args.assetIds ? 'selected' : args.folderId === undefined ? 'project' : args.recursive ? 'tree' : 'folder',
    unused: args.unused, orientation: args.orientation,
  });
  const spoken = requested.has('spoken') ? spokenMediaSearchHits(query, assets, limit) : [];
  let visual: VisualMediaSearchHit[] = [];
  let visualWarning: string | undefined;

  if (requested.has('visual')) {
    const projectId = ctx.getProjectId?.() ?? doc.activeTimelineId;
    const scopeId = await resolveSemanticScope(projectId);
    const revision = indexRevision();
    const records = await readFreshVectors(scopeId, assets.filter(isSemanticMedia), () => {
      visualWarning = 'Only cached visual indexes were available.';
    }).catch(error => {
      visualWarning = String(error);
      return [];
    });
    if (records.length) {
      const client = SemanticClient.forScope(scopeId);
      const controller = new AbortController();
      try {
        const preferred = typeof navigator !== 'undefined' && 'gpu' in navigator ? 'webgpu' : 'wasm';
        await loadWithFallback(client, preferred, controller.signal, (device) => client.load(device));
        const vector = await client.embedText(query);
        visual = visualMediaSearchHits(visualSegments(records, vector, assets, fps, Math.max(0, Number(args.minSeconds) || 0), limit,
          readSamplingConfig(scopeId.startsWith(LARGE_SCOPE_PREFIX))), assets);
      } catch (error) {
        visualWarning = error instanceof Error ? error.message : String(error);
      } finally {
        client.dispose();
      }
    }
    if (indexRevision() !== revision || activeSemanticScope(projectId) !== scopeId) return { error: 'Semantic index changed. Retry.' };
  }

  if (ctx.getDoc() !== doc) return { error: 'Project changed during search. Retry.' };
  const result = buildMediaSearchResult(query, visual.slice(0, limit), spoken.slice(0, limit), assets);
  return {
    ...result,
    ...(visualWarning ? { visualWarning } : {}),
    ...(requested.has('visual') && visual.length === 0 && !visualWarning
      ? { visualNote: 'No matching indexed segment. Check filters and index coverage.' }
      : {}),
  };
}
