export { SILENCE_TOOL_SCHEMAS, SILENCE_TOOL_NAMES } from './schemas/silence-tools';
// remove_silence - delete dead air (silent segment): native WebAudio analysis, no network connection.
// Detected in src/audio/silence.ts (relative voice level + absolute lower limit + breathing port),
// Edit in src/editor/silenceRebuild.ts(split/remove string batch, one step undo,
// Co-orbital ripple closure). The word-level path for transcribing clip belongs to clean_script, which is a gatekeeper here.
import type { AgentContext } from '../context';
import { activeTimeline, type TimelineItem } from '../../editor/types';
import { projectReduce, type Action } from '../../editor/reduce';
import { linkedItemIds } from '../../editor/linkGroups';
import { analyzeClipSilence, type SilenceSpan } from '../../audio/silence';
import { captureTimelineItemSource } from '../../editor/mediaSourceRevision';
import { timelineItemAssetId } from '../../editor/mediaAssetUsage';
import { vadSilenceRemovalEnabled } from '../../audio/vadPreference';
import { planSilenceRemoval, silenceRemovalBlocker, spansToLocalCuts } from '../../editor/silenceRebuild';
import { AmbiguousIdError, resolveById } from './timeline-target';
import { agentExportSignal } from './export-signal';

type Args = Record<string, unknown>;

type SilenceTargetItem = TimelineItem & { kind: 'video' | 'audio' };

function targetItems(ctx: AgentContext, itemId: unknown): SilenceTargetItem[] | { error: string } {
  const items = ctx.getState().items;
  const hasAudio = (item: TimelineItem): item is SilenceTargetItem => item.kind === 'video' || item.kind === 'audio';
  if (itemId === undefined) return items.filter(hasAudio);
  const q = typeof itemId === 'string' ? itemId.trim() : '';
  if (!q) return { error: 'itemId must be a non-empty clip ID' };
  try {
    const item = resolveById(items, q, 'item');
    return item && hasAudio(item) ? [item] : { error: `no audio/video clip ${q}` };
  } catch (error) {
    if (error instanceof AmbiguousIdError) return { error: error.message };
    throw error;
  }
}

export async function execSilenceTool(name: string, args: Args, ctx: AgentContext): Promise<unknown> {
  if (name !== 'remove_silence') return { error: `unknown tool ${name}` };
  const signal = agentExportSignal(ctx);
  if (signal.aborted) return { status: 'cancelled' };
  const targets = targetItems(ctx, args.itemId);
  if ('error' in targets) return targets;
  if (!vadSilenceRemovalEnabled()) {
    return {
      ok: true,
      edited: [],
      note: 'VAD 静音删除未启用（设置 → 本地模型 → 本地转写 → 删除静音（本地 VAD））；为避免把音乐、噪声或低声讲话当静音，未执行删除。请告知用户在该开关启用后重试。',
    };
  }
  const params = {
    thresholdDb: typeof args.thresholdDb === 'number' ? args.thresholdDb : undefined,
    minSilenceMs: typeof args.minSilenceMs === 'number' ? args.minSilenceMs : undefined,
    padMs: typeof args.padMs === 'number' ? args.padMs : undefined,
  };
  const state = ctx.getState();
  const doc = ctx.getDoc();
  const fps = state.fps;

  const skipped: Array<{ itemId: string; note: string }> = [];
  const edited: Array<{ itemId: string; removedSec: number; cuts: Array<{ fromSec: number; toSec: number }> }> = [];
  const allActions: Action[] = [];
  const spanCache = new Map<string, Promise<SilenceSpan[]>>();
  const assets = doc.assets ?? [];
  let draft = doc;

  const ordered = [...targets].sort((a, b) => a.track === b.track ? a.startFrame - b.startFrame : String(a.track).localeCompare(String(b.track)));
  for (const item of ordered) {
    if (signal.aborted) return { status: 'cancelled' };
    if (args.dryRun !== true && state.tracks?.[item.track]?.locked) {
      skipped.push({ itemId: item.id, note: '目标片段所在轨道已锁定' });
      continue;
    }
    // The ordinary remove action expands to every linked member. This VAD
    // only reviewed the target's audio, so it cannot approve companion clips.
    if (linkedItemIds(state, [item.id]).length > 1) {
      skipped.push({ itemId: item.id, note: '片段与其他片段联动，静音分析无法确认联动片段可安全删除' });
      continue;
    }
    const blocker = silenceRemovalBlocker(item);
    if (blocker) {
      skipped.push({ itemId: item.id, note: blocker });
      continue;
    }
    try {
      const linkedId = timelineItemAssetId(item, assets);
      const asset = assets.find(candidate => candidate.id === linkedId && candidate.src === item.src);
      const { src, sourceRevision } = captureTimelineItemSource(item, asset ? assets : []);
      const assetId = asset?.id ?? JSON.stringify(['timeline-clip', doc.activeTimelineId, item.id]);
      const cacheKey = JSON.stringify([assetId, src, sourceRevision]);
      if (!spanCache.has(cacheKey)) {
        spanCache.set(cacheKey, analyzeClipSilence(src, params, {
          assetId,
          sourceRevision,
          featureEnabled: true,
          signal,
        }));
      }
      const spans = await spanCache.get(cacheKey)!;
      const cuts = spansToLocalCuts(item, spans, fps);
      if (!cuts.length) continue;
      const current = activeTimeline(draft).items.find(candidate => candidate.id === item.id);
      if (!current) continue;
      const plan = planSilenceRemoval(current, cuts, () => crypto.randomUUID());
      if (!plan.actions.length) continue;
      const next = projectReduce(draft, { type: 'batch', actions: plan.actions, requireAll: true });
      if (next === draft) {
        skipped.push({ itemId: item.id, note: '波纹删除无法完整应用，可能涉及锁定轨道或联动冲突' });
        continue;
      }
      draft = next;
      allActions.push(...plan.actions);
      edited.push({
        itemId: item.id,
        removedSec: Math.round((plan.removedFrames / fps) * 100) / 100,
        cuts: plan.cuts.map((c) => ({
          fromSec: Math.round((c.fromFrame / fps) * 100) / 100,
          toSec: Math.round((c.toFrame / fps) * 100) / 100,
        })),
      });
    } catch (e) {
      skipped.push({ itemId: item.id, note: `分析失败: ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  if (signal.aborted) return { status: 'cancelled' };
  if (args.dryRun !== true && (ctx.getDoc() !== doc
    || ordered.some(item => !state.tracks?.[item.track]?.locked && ctx.getState().tracks?.[item.track]?.locked))) {
    return { error: 'timeline or clip changed during silence analysis; retry' };
  }
  if (args.dryRun === true) {
    return { ok: true, dryRun: true, wouldEdit: edited, ...(skipped.length ? { skipped } : {}) };
  }
  if (allActions.length) ctx.commands.batch(allActions, '删除静音', true);
  return {
    ok: true,
    edited,
    ...(skipped.length ? { skipped } : {}),
    ...(edited.length ? {} : { note: '未发现可删的死气段(阈值内没有足够长的静音)' }),
  };
}
