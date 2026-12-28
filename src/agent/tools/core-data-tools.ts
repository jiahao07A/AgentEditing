import type { AgentContext } from '../context';
import { projectReduce, type Action } from '../../editor/reduce';
import {
  ASPECT_PRESETS,
  activeTimeline,
  hasLockedClips,
  resolveTrackId,
  timelineTrackIds,
  trackAlias,
  trackKind,
  type AspectFit,
  type TimelineItem,
} from '../../editor/types';
import { projectTimelineItem } from './timeline-item-projection';
import { AmbiguousIdError, resolveById } from './timeline-target';

type Args = Record<string, unknown>;

export const CORE_DATA_TOOL_NAMES = new Set([
  'read_timeline',
  'update_item_props',
  'move_item',
  'set_item_timing',
  'duplicate_item',
  'remove_item',
  'split_item',
  'clear_timeline',
  'set_aspect_ratio',
]);

function findItem(ctx: AgentContext, itemId: unknown) {
  return resolveById(ctx.getState().items, itemId, 'item') ?? null;
}

function readTimeline(ctx: AgentContext): unknown {
  const state = ctx.getState();
  return {
    fps: state.fps,
    tracks: timelineTrackIds(state).map((id) => ({
      id,
      alias: trackAlias(state, id),
      trackType: trackKind(state, id),
    })),
    items: state.items.map((item) => ({
      ...projectTimelineItem(item, state, ctx.getDoc().assets),
      props: item.props,
      zoom: item.zoom ?? null,
      effects: (item.effects ?? []).map((effect) => ({
        effectId: effect.id,
        assetId: effect.assetId,
        overrides: effect.overrides ?? {},
      })),
    })),
    transitions: (state.transitions ?? []).map((transition) => ({
      id: transition.id,
      type: transition.type,
      assetId: `builtin:tr-${transition.type}`,
      durationInFrames: transition.durationInFrames,
      outgoingItemId: transition.outgoingItemId,
      incomingItemId: transition.incomingItemId,
      trackId: transition.trackId,
    })),
  };
}

function setItemTiming(args: Args, ctx: AgentContext, item: TimelineItem): unknown {
  const actions: Action[] = [];
  if (args.startFrame !== undefined || args.durationInFrames !== undefined) {
    actions.push({
      type: 'retime', id: item.id,
      startFrame: args.startFrame as number,
      durationInFrames: args.durationInFrames as number,
      ripple: args.ripple === true,
    });
  }
  const fps = ctx.getState().fps;
  const toFrames = (value: unknown) => typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.round(value * fps))
    : undefined;
  const fadeInFrames = toFrames(args.fadeInSeconds);
  const fadeOutFrames = toFrames(args.fadeOutSeconds);
  if (fadeInFrames !== undefined || fadeOutFrames !== undefined) {
    actions.push({ type: 'setFade', id: item.id, fadeInFrames, fadeOutFrames });
  }
  if (!actions.length) return { error: 'Provide a start, duration or fade' };
  // Retime can be blocked by a linked track or collision. Never apply the
  // fade by itself when the requested timing could not be achieved.
  const doc = ctx.getDoc();
  const next = projectReduce(doc, { type: 'batch', actions, requireAll: true });
  const placed = activeTimeline(next).items.find(candidate => candidate.id === item.id);
  if (next === doc || !placed
      || (args.startFrame !== undefined && placed.startFrame !== Math.round(Number(args.startFrame)))
      || (args.durationInFrames !== undefined && placed.durationInFrames !== Math.round(Number(args.durationInFrames)))) {
    return { error: 'Timing was not applied. Check source duration, neighboring clips and linked track locks.' };
  }
  ctx.commands.batch(actions, 'Set clip timing', true);
  return {
    ok: true,
    itemId: item.id,
    ripple: args.ripple === true,
    ...(fadeInFrames !== undefined ? { fadeInFrames: placed.fadeInFrames ?? 0 } : {}),
    ...(fadeOutFrames !== undefined ? { fadeOutFrames: placed.fadeOutFrames ?? 0 } : {}),
  };
}

function mutateItem(name: string, args: Args, ctx: AgentContext): unknown {
  const item = findItem(ctx, args.itemId);
  if (!item) return { error: `no item ${args.itemId}` };
  const state = ctx.getState();
  if (state.tracks?.[item.track]?.locked) return { error: `track ${item.track} is locked` };
  if (name === 'set_item_timing') return setItemTiming(args, ctx, item);
  if (name === 'update_item_props') {
    ctx.commands.updateItemProps(item.id, (args.props ?? {}) as Args);
    return { ok: true, itemId: item.id, updated: Object.keys((args.props ?? {}) as Args) };
  }
  if (name === 'move_item') {
    const kind = item.kind === 'audio' ? 'audio' : 'video';
    const track = args.track === undefined ? undefined : resolveTrackId(ctx.getState(), args.track, kind);
    if (args.track !== undefined && !track) return { error: `no compatible track ${args.track}` };
    if (track && state.tracks?.[track]?.locked) return { error: `track ${track} is locked` };
    const startFrame = args.startFrame === undefined ? item.startFrame : Math.round(Number(args.startFrame));
    const next = projectReduce(ctx.getDoc(), { type: 'move', id: item.id, track: track ?? undefined, startFrame });
    const moved = activeTimeline(next).items.find(candidate => candidate.id === item.id);
    if (!moved || moved.startFrame !== startFrame || moved.track !== (track ?? item.track)) {
      return { error: 'Cannot move the clip to that position. Check collisions and linked track locks.' };
    }
    ctx.commands.moveItem(item.id, { track: track ?? undefined, startFrame });
    return { ok: true, itemId: item.id };
  }
  if (name === 'duplicate_item') ctx.commands.duplicateItem(item.id);
  else if (name === 'remove_item') {
    const doc = ctx.getDoc();
    const ripple = args.ripple === true;
    if (projectReduce(doc, { type: 'remove', id: item.id, ripple }) === doc) {
      return { error: 'Cannot remove the clip. Check linked track locks and ripple conflicts.' };
    }
    if (ripple) ctx.commands.rippleDeleteItem(item.id);
    else ctx.commands.removeItem(item.id);
  } else if (name === 'split_item') {
    const at = Math.round(Number(args.atFrame));
    if (!Number.isFinite(at) || at <= item.startFrame || at >= item.startFrame + item.durationInFrames) {
      return { error: 'atFrame must be inside the clip' };
    }
    ctx.commands.splitItem(item.id, at);
  }
  if (name === 'duplicate_item') return { ok: true, duplicated: item.name };
  if (name === 'remove_item') return { ok: true, removed: item.name, ripple: args.ripple === true };
  return { ok: true, itemId: item.id };
}

function mutateProject(name: string, args: Args, ctx: AgentContext): unknown {
  if (name === 'clear_timeline') {
    if (hasLockedClips(ctx.getState())) return { error: 'Cannot clear clips on locked tracks' };
    ctx.commands.clearTimeline();
    return { ok: true };
  }
  const preset = ASPECT_PRESETS.find((candidate) => candidate.label === String(args.ratio));
  if (!preset) return { error: `unknown ratio ${args.ratio}` };
  const fit = (args.fit as AspectFit) ?? ctx.getState().fit ?? 'contain';
  ctx.commands.setAspect(preset.width, preset.height, fit);
  return { ok: true, ratio: preset.label, width: preset.width, height: preset.height, fit };
}

export function execCoreDataTool(name: string, args: Args, ctx: AgentContext): unknown | undefined {
  if (name === 'read_timeline') return readTimeline(ctx);
  if (name === 'clear_timeline' || name === 'set_aspect_ratio') return mutateProject(name, args, ctx);
  if ([
    'update_item_props',
    'move_item',
    'set_item_timing',
    'duplicate_item',
    'remove_item',
    'split_item',
  ].includes(name)) {
    try {
      return mutateItem(name, args, ctx);
    } catch (error) {
      if (error instanceof AmbiguousIdError) return { error: error.message };
      throw error;
    }
  }
  return undefined;
}
