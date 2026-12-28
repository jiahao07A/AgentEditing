import { nleExportState } from '../../export/nleExportPlan';
export { MG_VIDEO_TOOL_SCHEMAS, MG_VIDEO_TOOL_NAMES } from './schemas/mg-video-tools';
import type { AgentContext } from '../context';
import type { MediaAsset, Timeline, TimelineItem } from '../../editor/types';
import type { Tpl } from '../../types';
import { exportClipMov } from '../../media/clipExport';
import { fitExportFilename, sanitizeFileName } from '../../media/fileName';
import { createFileNameAllocator } from '../../media/importQueue';
import { motionGraphicRenderFilename, motionGraphicRenderKey } from '../../export/motionGraphicRefs';
import { convertClip, registerConvertedVideo } from './mg-video-conversion';
import { AmbiguousIdError, resolveIdPrefix, resolveTimeline } from './timeline-target';
import { agentExportSignal } from './export-signal';

type Args = Record<string, unknown>;

const strs = (v: unknown): string[] =>
  (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : typeof v === 'string' ? [v] : [])
    .map((s) => s.trim()).filter(Boolean);

/** resolve one or many MG clips from itemId/itemIds (preferred) or assetId/assetIds. */
export function resolveMgItems(items: TimelineItem[], args: Args): TimelineItem[] {
  const out: TimelineItem[] = [];
  const seen = new Set<string>();
  const push = (it: TimelineItem | undefined) => { if (it && !seen.has(it.id)) { seen.add(it.id); out.push(it); } };
  const itemIds = new Set(items.map(item => item.id));
  const assetIds = new Set(items.flatMap(item => [item.templateId, item.src]).filter((id): id is string => !!id));
  for (const q of [...strs(args.itemId), ...strs(args.itemIds)]) {
    const id = resolveIdPrefix(itemIds, q, 'item');
    push(items.find(item => item.id === id));
  }
  for (const q of [...strs(args.assetId), ...strs(args.assetIds)]) {
    const id = resolveIdPrefix(assetIds, q, 'asset');
    if (id) push(items.find(item => item.templateId === id || item.src === id));
  }
  return out;
}

export interface MotionGraphicExportTarget {
  item: TimelineItem;
  assetId: string;
  assetName: string;
  usesTimelineInstance: boolean;
}

export interface MotionGraphicExportPlanEntry extends MotionGraphicExportTarget {
  renderKey: string;
  filename: string;
}

interface SkippedMotionGraphicTarget {
  id: string;
  reason: 'hidden_track' | 'not_found' | 'not_motion_graphic';
}

// A library default has no timeline track. Give it a clean video track for
// both filename identity and rendering, even if the project's V1 is muted.
function exportTimeline(state: Timeline, target: MotionGraphicExportTarget): Timeline {
  if (target.usesTimelineInstance) return state;
  const { item } = target;
  return { ...state, tracks: { [item.track]: { kind: 'video' } }, trackOrder: [item.track], items: [item] };
}

function assetDefaultItem(state: Timeline, asset: MediaAsset): TimelineItem {
  return {
    id: `asset-default-${asset.id}`,
    track: 'V1',
    startFrame: 0,
    durationInFrames: Math.max(1, asset.durationInFrames),
    name: asset.name,
    kind: 'motion-graphic',
    templateId: asset.id,
    code: asset.code,
    props: { ...asset.props },
    width: asset.width ?? state.width,
    height: asset.height ?? state.height,
  };
}

function templateDefaultItem(template: Tpl): TimelineItem {
  return {
    id: `template-default-${template.id}`,
    track: 'V1',
    startFrame: 0,
    durationInFrames: Math.max(1, template.durationInFrames),
    name: template.name,
    kind: 'motion-graphic',
    templateId: template.id,
    code: template.code,
    props: { ...template.props },
    width: template.width,
    height: template.height,
  };
}

/** Resolve edited timeline instances or pristine asset/template defaults for ProRes export. */
export function resolveMotionGraphicExportTargets(
  state: Timeline,
  args: Args,
  assets: MediaAsset[],
  templates: Tpl[],
  skipped?: SkippedMotionGraphicTarget[],
): MotionGraphicExportTarget[] {
  const originalItems = state.items;
  state = nleExportState(state, args.includeHiddenTracks === true);
  // Resolve identity before track filtering. A hidden exact match must never
  // redirect the export to a visible clip with a longer ID.
  const itemIds = new Set(originalItems.map(item => item.id));
  const mgAssets = assets.filter(asset => asset.kind === 'motion-graphic');
  const sourceIds = new Set([...mgAssets, ...templates].map(source => source.id));
  for (const item of originalItems) {
    if (item.kind === 'motion-graphic' && item.templateId) sourceIds.add(item.templateId);
  }
  const targets: MotionGraphicExportTarget[] = [];
  const seen = new Set<string>();
  const push = (target: MotionGraphicExportTarget | null) => {
    if (!target) return;
    const identity = target.usesTimelineInstance ? `item:${target.item.id}` : `asset:${target.assetId}`;
    if (seen.has(identity)) return;
    seen.add(identity);
    targets.push(target);
  };

  for (const query of [...strs(args.itemId), ...strs(args.itemIds)]) {
    const id = resolveIdPrefix(itemIds, query, 'item');
    const item = state.items.find(candidate => candidate.id === id);
    if (!item || item.kind !== 'motion-graphic') {
      skipped?.push({ id: query, reason: item ? 'not_motion_graphic' : id ? 'hidden_track' : 'not_found' });
      continue;
    }
    const source = item.templateId
      ? mgAssets.find(asset => asset.id === item.templateId)
        ?? templates.find(template => template.id === item.templateId)
      : undefined;
    push({
      item,
      assetId: item.templateId ?? item.id,
      assetName: source?.name ?? item.name,
      usesTimelineInstance: true,
    });
  }

  const preferTimelineInstance = args.preferTimelineInstance !== false;
  for (const query of [...strs(args.assetId), ...strs(args.assetIds)]) {
    if (!sourceIds.has(query) && assets.some(asset => asset.id === query)) {
      skipped?.push({ id: query, reason: 'not_motion_graphic' });
      continue;
    }
    const canonicalId = resolveIdPrefix(sourceIds, query, 'asset');
    if (!canonicalId) {
      skipped?.push({ id: query, reason: 'not_found' });
      continue;
    }
    const asset = mgAssets.find(entry => entry.id === canonicalId);
    const template = asset ? undefined : templates.find(entry => entry.id === canonicalId);
    const instance = state.items.find(item => item.kind === 'motion-graphic' && item.templateId === canonicalId);

    // Do not substitute a pristine default for a hidden timeline instance.
    const hidden = !instance && originalItems.some(item =>
      item.kind === 'motion-graphic' && item.templateId === canonicalId);
    if (hidden && (preferTimelineInstance || (!asset && !template))) {
      skipped?.push({ id: query, reason: 'hidden_track' });
      continue;
    }
    if (preferTimelineInstance && instance) {
      push({
        item: instance,
        assetId: canonicalId,
        assetName: asset?.name ?? template?.name ?? instance.name,
        usesTimelineInstance: true,
      });
    } else if (asset) {
      push({ item: assetDefaultItem(state, asset), assetId: asset.id, assetName: asset.name, usesTimelineInstance: false });
    } else if (template) {
      push({ item: templateDefaultItem(template), assetId: template.id, assetName: template.name, usesTimelineInstance: false });
    } else if (instance) {
      push({ item: instance, assetId: instance.templateId ?? instance.id, assetName: instance.name, usesTimelineInstance: true });
    }
  }
  return targets;
}

export function buildMotionGraphicExportPlan(
  state: Timeline,
  targets: MotionGraphicExportTarget[],
  args: Args,
): MotionGraphicExportPlanEntry[] {
  const filenameMode = args.filenameMode === 'xml' ? 'xml' : 'asset';
  const customName = targets.length === 1 && typeof args.name === 'string' && args.name.trim()
    ? args.name.trim()
    : null;
  const seenXmlKeys = new Set<string>();
  const allocate = createFileNameAllocator([], fitExportFilename);
  const plan: MotionGraphicExportPlanEntry[] = [];
  for (const target of targets) {
    const renderKey = motionGraphicRenderKey(target.item, exportTimeline(state, target));
    if (filenameMode === 'xml' && seenXmlKeys.has(renderKey)) continue;
    seenXmlKeys.add(renderKey);
    const filename = filenameMode === 'xml'
      ? motionGraphicRenderFilename(renderKey)
      : allocate(`${sanitizeFileName(customName ?? target.assetName, 'motion-graphic')}.mov`);
    plan.push({ ...target, renderKey, filename });
  }
  return plan;
}

export async function runMotionGraphicExportPlan(
  state: Timeline,
  plan: MotionGraphicExportPlanEntry[],
  render: (timeline: Timeline, item: TimelineItem, filename: string, signal?: AbortSignal) => Promise<void> =
    (timeline, item, filename, signal) => exportClipMov(timeline, item, { filename, signal }),
  signal?: AbortSignal,
): Promise<{
  exported: MotionGraphicExportPlanEntry[];
  failed: Array<{ itemId: string; renderKey: string; filename: string; error: string }>;
  cancelled: boolean;
}> {
  const exported: MotionGraphicExportPlanEntry[] = [];
  const failed: Array<{ itemId: string; renderKey: string; filename: string; error: string }> = [];
  for (const entry of plan) {
    if (signal?.aborted) break;
    if (entry.item.kind !== 'motion-graphic') {
      failed.push({
        itemId: entry.item.id,
        renderKey: entry.renderKey,
        filename: entry.filename,
        error: 'item is not a motion graphic',
      });
      continue;
    }
    try {
      await render(exportTimeline(state, entry), entry.item, entry.filename, signal);
      exported.push(entry);
    } catch (error) {
      if (signal?.aborted) break;
      failed.push({
        itemId: entry.item.id,
        renderKey: entry.renderKey,
        filename: entry.filename,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { exported, failed, cancelled: signal?.aborted === true };
}

/** export_motion_graphic_prores: transparent ProRes 4444 .mov per clip (browser download). */
async function exportProres(args: Args, ctx: AgentContext): Promise<unknown> {
  const signal = agentExportSignal(ctx);
  if (signal.aborted) return { ok: false, status: 'cancelled', exported: [], renders: [] };
  const skipped: SkippedMotionGraphicTarget[] = [];
  let state: Timeline;
  let targets: MotionGraphicExportTarget[];
  try {
    state = resolveTimeline(ctx, typeof args.timelineId === 'string' ? args.timelineId : undefined);
    targets = resolveMotionGraphicExportTargets(state, args, ctx.getDoc().assets ?? [], ctx.templates, skipped);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  if (!targets.length) {
    if (skipped.length) return {
      error: `no exportable MG target (${skipped.map(target => `${target.id}: ${target.reason}`).join(', ')})`,
      skipped,
    };
    return { error: 'no MG clip or asset found; pass itemId(s) (preferred) or assetId(s)' };
  }
  state = nleExportState(state, args.includeHiddenTracks === true);
  const plan = buildMotionGraphicExportPlan(state, targets, args);
  const { exported, failed, cancelled } = await runMotionGraphicExportPlan(state, plan, undefined, signal);
  return {
    ok: !cancelled && exported.length > 0,
    ...(cancelled ? { status: 'cancelled' } : {}),
    timeline: { id: state.id, name: state.name },
    exported: exported.map((entry) => entry.filename.replace(/\.mov$/i, '')),
    renders: exported.map((entry) => ({
      itemId: entry.item.id,
      assetId: entry.assetId,
      renderKey: entry.renderKey,
      filename: entry.filename,
      usedTimelineInstance: entry.usesTimelineInstance,
    })),
    ...(failed.length ? { failed } : {}),
    ...(skipped.length ? { skipped } : {}),
    format: 'prores4444_mov',
    transparent: true,
  };
}

export async function execMgVideoTool(name: string, args: Args, ctx: AgentContext): Promise<unknown> {
  try {
    if (name === 'convert_motion_graphic_to_video') return await convertClip(args, ctx);
    if (name === 'register_converted_video') return await registerConvertedVideo(args, ctx);
    if (name === 'export_motion_graphic_prores') return await exportProres(args, ctx);
    return { error: `unknown tool ${name}` };
  } catch (error) {
    if (error instanceof AmbiguousIdError) return { error: error.message };
    throw error;
  }
}
