export { SCENE_DETECTION_TOOL_SCHEMAS, SCENE_DETECTION_TOOL_NAMES } from './schemas/scene-detection-tools';
import type { AgentContext } from '../context';
import type { MediaAsset, TimelineItem } from '../../editor/types';
import { timelineItemAssetId } from '../../editor/mediaAssetUsage';
import { AmbiguousIdError, resolveById } from './timeline-target';
import { agentExportSignal } from './export-signal';
import type { SceneChange } from '../../scene-detection/detect';
import {
  mapScenesToItem,
  sceneMarkerActions,
  sceneSplitActions,
} from '../../scene-detection/apply';

type Args = Record<string, unknown>;
type ApplyMode = 'report' | 'markers' | 'split';

function sourceFor(ctx: AgentContext, args: Args): { asset: MediaAsset | null; item: TimelineItem | null; src: string } | { error: string } {
  const state = ctx.getState();
  const assets = ctx.getDoc().assets;
  const item = resolveById(state.items, String(args.itemId ?? '').trim(), 'item') ?? null;
  if (args.itemId !== undefined && !item) return { error: `timeline item not found: ${String(args.itemId)}` };
  if (item && item.kind !== 'video' && item.kind !== 'gif') return { error: `item ${item.id} is ${item.kind}; scene detection requires video/gif` };
  const linked = item && timelineItemAssetId(item, assets);
  const asset = (args.assetId !== undefined
    ? resolveById(assets, String(args.assetId ?? '').trim(), 'asset')
    : assets.find(candidate => candidate.id === linked)) ?? null;
  if (args.assetId !== undefined && !asset) return { error: `media asset not found: ${String(args.assetId)}` };
  if (item && asset && (item.src !== asset.src || linked !== asset.id)) {
    return { error: 'itemId and assetId do not refer to the same source' };
  }
  if (asset && asset.kind !== 'video' && asset.kind !== 'gif') return { error: `asset ${asset.id} is ${asset.kind}; scene detection requires video/gif` };
  const src = item?.src ?? asset?.src ?? '';
  if (!src) return { error: 'itemId or assetId is required and must resolve to a source video' };
  if (!src.startsWith('/media/uploads/')) {
    return { error: 'scene detection requires a persisted local media source under /media/uploads; finish uploading or relink the asset first' };
  }
  return { asset, item, src };
}

export async function execSceneDetectionTool(name: string, args: Args, ctx: AgentContext): Promise<unknown> {
  if (name !== 'detect_scenes') return { error: `unknown tool ${name}` };
  const signal = agentExportSignal(ctx);
  if (signal.aborted) return { status: 'cancelled' };
  let target: ReturnType<typeof sourceFor>;
  try {
    target = sourceFor(ctx, args);
  } catch (error) {
    if (error instanceof AmbiguousIdError) return { error: error.message };
    throw error;
  }
  if ('error' in target) return target;
  const apply = (args.apply === 'markers' || args.apply === 'split' ? args.apply : 'report') as ApplyMode;
  if (apply !== 'report' && !target.item) return { error: `apply=${apply} requires itemId so source cuts can be mapped onto the timeline` };
  if (target.item && ctx.getState().tracks?.[target.item.track]?.locked && apply !== 'report') {
    return { error: `track containing ${target.item.id} is locked` };
  }

  const timelineId = ctx.getDoc().activeTimelineId;
  const fps = ctx.getState().fps;
  const minSceneSeconds = Number(args.minSceneSeconds);
  const body = {
    src: target.src,
    threshold: Number.isFinite(Number(args.threshold)) ? Number(args.threshold) : undefined,
    minSceneMs: Number.isFinite(minSceneSeconds) ? Math.round(minSceneSeconds * 1000) : undefined,
    maxScenes: Number.isFinite(Number(args.maxScenes)) ? Number(args.maxScenes) : undefined,
  };
  const response = await fetch('/api/detect-scenes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  }).catch(error => {
    if (signal.aborted) return null;
    throw error;
  });
  if (!response || signal.aborted) return { status: 'cancelled' };
  const result = (await response.json().catch(() => ({}))) as {
    error?: string;
    durationMs?: number;
    threshold?: number;
    minSceneMs?: number;
    scenes?: SceneChange[];
  };
  if (!response.ok) return { error: result.error ?? `scene detection failed (${response.status})` };
  if (signal.aborted) return { status: 'cancelled' };
  const scenes = result.scenes ?? [];
  const mapped = target.item ? mapScenesToItem(scenes, target.item, fps) : [];

  if (target.item && apply !== 'report' && mapped.length) {
    const live = ctx.getState();
    if (ctx.getDoc().activeTimelineId !== timelineId || live.fps !== fps
        || !live.items.includes(target.item) || live.tracks?.[target.item.track]?.locked) {
      return { error: 'timeline or clip changed during scene detection; run detection again' };
    }
    const actions = apply === 'markers'
      ? sceneMarkerActions(target.item, mapped)
      : sceneSplitActions(target.item, mapped);
    ctx.commands.batch(actions, apply === 'markers' ? 'Add scene markers' : 'Split clip at scene changes');
  }

  return {
    ok: true,
    apply,
    assetId: target.asset?.id ?? null,
    itemId: target.item?.id ?? null,
    durationMs: result.durationMs ?? null,
    threshold: result.threshold ?? null,
    minSceneMs: result.minSceneMs ?? null,
    detectedCount: scenes.length,
    applicableCount: target.item ? mapped.length : null,
    appliedCount: apply === 'report' ? 0 : mapped.length,
    scenes: target.item
      ? mapped.map((scene) => ({
          sourceTimeMs: scene.timeMs,
          timelineFrame: scene.timelineFrame,
          itemLocalFrame: scene.itemLocalFrame,
          score: scene.score,
          kind: scene.kind,
        }))
      : scenes.map((scene) => ({ sourceTimeMs: scene.timeMs, score: scene.score, kind: scene.kind })),
  };
}
