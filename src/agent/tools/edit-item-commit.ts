import type { AgentContext } from '../context';
import type { ClipEffect, TimelineItem, TransitionType, ZoomEffect } from '../../editor/types';
import { activeTimeline } from '../../editor/types';
import { introducesTrackOverlap } from '../../editor/trackCollision';
import { applyGeneric } from './edit-item-generic';
import { transitionAssetId } from './library-catalog';
import { describeClip, findItem, type OpResult } from './edit-item-shared';
import { replaceTimelineItemAsset } from './edit-item-pool-replacement';
import { linkedItemIds, moveLockedItemIds } from '../../editor/linkGroups';
import { makeDraft } from '../../editor/store';
import type { EditorCommands } from '../../editor/storeCommands';

/** Every plan has resolved its targets against the current private draft.
 * Check locks here, including the implicit members of group edits. */
function lockedPlanTrack(ctx: AgentContext, plan: OpResult): string | undefined {
  const state = ctx.getState();
  const transition = plan.kind === 'transition' && typeof plan.id === 'string'
    ? state.transitions?.find(item => item.id === plan.id)
    : undefined;
  const ids = [plan.itemId, plan.targetItemId, plan.incomingItemId, plan.outgoingItemId,
    transition?.incomingItemId, transition?.outgoingItemId]
    .filter((id): id is string => typeof id === 'string');
  const editsGroup = plan.plan === 'genericDelete' || (plan.plan === 'genericUpdate'
    && (plan.durationInFrames !== undefined || plan.srcInFrame !== undefined));
  const movesGroup = plan.plan === 'genericUpdate' && (plan.track !== undefined || plan.startFrame !== undefined);
  const targets = new Set([
    ...(editsGroup ? linkedItemIds(state, ids) : ids),
    ...(movesGroup ? moveLockedItemIds(state, ids) : []),
  ]);
  const tracks = [plan.track, transition?.trackId,
    ...state.items.filter(item => targets.has(item.id)).map(item => item.track)];
  return tracks.find((track): track is string => typeof track === 'string' && state.tracks?.[track]?.locked === true);
}

export function commitPlan(ctx: AgentContext, plan: OpResult, ripple = false): OpResult {
  if (!plan.ok || plan.error) return plan;
  const lockedTrack = lockedPlanTrack(ctx, plan);
  if (lockedTrack) return { error: `track ${lockedTrack} is locked` };
  const name = String(plan.plan);
  if (['setZoom', 'addEffect', 'updateEffect', 'setEffects', 'clearZoom'].includes(name)) {
    return commitVisualPlan(ctx, plan);
  }
  if (['addTransition', 'setTransition', 'removeTransition'].includes(name)) {
    return commitTransitionPlan(ctx, plan);
  }
  if (name === 'addAudio') return commitAudioPlan(ctx, plan, ripple);
  if (name === 'addMg') return commitMotionGraphicPlan(ctx, plan, ripple);
  if (name === 'addMedia') return commitMediaPlan(ctx, plan);
  if (name === 'replacePoolAsset') return commitPoolAssetReplacement(ctx, plan);
  if (name === 'addText') return commitTextPlan(ctx, plan, ripple);
  if (name === 'addSolid') return commitSolidPlan(ctx, plan, ripple);
  if (name === 'genericUpdate' || name === 'genericDelete' || name === 'slip'
    || name === 'replaceMedia' || name === 'relinkMedia') {
    return applyGeneric(plan, ctx.commands, id => ctx.getState().items.find(item => item.id === id))
      ?? { error: `unknown plan ${name}` };
  }
  return { error: `unknown plan ${name}` };
}

function commitPoolAssetReplacement(ctx: AgentContext, plan: OpResult): OpResult {
  const doc = ctx.getDoc();
  const asset = doc.assets.find((candidate) => candidate.id === plan.assetId);
  if (!asset) return { error: `pool asset vanished: ${String(plan.assetId)}` };
  const next = replaceTimelineItemAsset(doc, doc.activeTimelineId, String(plan.itemId), asset, {
    durationInFrames: Number(plan.durationInFrames),
    srcInFrame: typeof plan.srcInFrame === 'number' ? plan.srcInFrame : undefined,
  });
  const timeline = activeTimeline(next);
  const item = timeline.items.find(candidate => candidate.id === plan.itemId);
  if (!item) return { error: `clip vanished: ${String(plan.itemId)}` };
  if (introducesTrackOverlap(activeTimeline(doc), timeline)) {
    return { error: `Replacement of ${item.id} would overlap another clip on track ${item.track}.` };
  }
  ctx.commands.applyDoc(next);
  return {
    ok: true,
    plan: 'replacePoolAsset',
    itemId: plan.itemId,
    assetId: asset.id,
    kind: asset.kind,
    track: item.track,
    startFrame: item.startFrame,
    durationInFrames: plan.durationInFrames,
    sourceStartFrame: plan.sourceStartFrame,
    sourceDurationInFrames: plan.sourceDurationInFrames,
  };
}

function commitVisualPlan(ctx: AgentContext, plan: OpResult): OpResult {
  if (plan.plan === 'setZoom') return commitZoom(ctx, plan);
  if (plan.plan === 'addEffect' || plan.plan === 'updateEffect') {
    const item = findItem(ctx.getState().items, plan.targetItemId)!;
    const effects = plan.plan === 'addEffect'
      ? [...(item.effects ?? []), plan.effect as ClipEffect]
      : (item.effects ?? []).map((effect, index) =>
        index === Number(plan.index) ? plan.effect as ClipEffect : effect);
    ctx.commands.setItemEffects(item.id, effects);
    return { ok: true, kind: 'effect', ...describeClip({ ...item, effects }) };
  }
  if (plan.plan === 'setEffects') {
    ctx.commands.setItemEffects(String(plan.targetItemId), plan.effects as ClipEffect[]);
    return { ok: true, deleted: 'effect', itemId: plan.targetItemId, remaining: plan.remaining };
  }
  ctx.commands.setItemZoom(String(plan.targetItemId), null);
  return { ok: true, deleted: 'zoom', itemId: plan.targetItemId };
}

function commitZoom(ctx: AgentContext, plan: OpResult): OpResult {
  const zoom = plan.zoom as ZoomEffect;
  ctx.commands.setItemZoom(String(plan.targetItemId), zoom);
  const current = findItem(ctx.getState().items, plan.targetItemId)
    ?? { id: String(plan.targetItemId) } as TimelineItem;
  return {
    ok: true,
    kind: 'zoom',
    ...describeClip({ ...current, zoom }),
    applied: zoom,
  };
}

function commitTransitionPlan(ctx: AgentContext, plan: OpResult): OpResult {
  if (plan.plan === 'setTransition') {
    ctx.commands.setTransition(
      String(plan.id),
      plan.patch as Partial<{ type: TransitionType; durationInFrames: number }>,
    );
    return { ok: true, kind: 'transition', id: plan.id, patch: plan.patch };
  }
  if (plan.plan === 'removeTransition') {
    ctx.commands.removeTransition(String(plan.id));
    return { ok: true, deleted: 'transition', id: plan.id };
  }
  const id = ctx.commands.addTransition(
    String(plan.incomingItemId),
    plan.type as TransitionType,
    plan.durationInFrames as number | undefined,
    plan.custom as { frag: string; uniforms: Record<string, number>; label: string } | undefined,
  );
  if (!ctx.getState().transitions?.some(transition => transition.id === id)) {
    return { error: 'The transition could not be added.' };
  }
  return {
    ok: true,
    kind: 'transition',
    transition: {
      id,
      type: plan.type,
      assetId: plan.assetId ?? transitionAssetId(plan.type as TransitionType),
      durationInFrames: plan.durationInFrames,
      outgoingItemId: plan.outgoingItemId,
      incomingItemId: plan.incomingItemId,
    },
  };
}

function commitPlacement(
  ctx: AgentContext,
  plan: OpResult,
  add: (commands: EditorCommands) => void,
  rejection: string,
): TimelineItem | { error: string } {
  // Editor commands may snap a requested frame to a free interval. Keep an
  // explicit insert provisional until its actual track and frame are known.
  const draft = plan.startFrame === undefined ? undefined : makeDraft(ctx.getDoc());
  const target = draft ?? ctx;
  const beforeIds = new Set(target.getState().items.map(item => item.id));
  add(target.commands);
  const item = target.getState().items.find(candidate => !beforeIds.has(candidate.id));
  if (!item) return { error: rejection };
  if (draft) {
    if (item.startFrame !== plan.startFrame || item.track !== plan.track) {
      const hint = plan.plan === 'addMedia'
        ? ' or replace in place using updates: [{type, itemId, assetId, sourceStartFrame}]'
        : '';
      return { error: `Cannot place at frame ${plan.startFrame} on ${plan.track}. Choose a free interval${hint}.` };
    }
    ctx.commands.applyDoc(draft.getDoc());
  }
  return item;
}

function commitAudioPlan(ctx: AgentContext, plan: OpResult, ripple: boolean): OpResult {
  const actual = commitPlacement(ctx, plan, commands => commands.addAudio(
    {
      id: `sfx_${plan.sfxId}`,
      name: String(plan.name),
      category: 'sfx',
      src: String(plan.src),
      durationInFrames: Number(plan.durationInFrames),
    },
    {
      track: plan.track as string | undefined,
      startFrame: plan.startFrame as number | undefined,
      ripple,
    },
  ), 'The target track did not accept the audio clip.');
  if ('error' in actual) return actual;
  return {
    ok: true,
    kind: 'audio',
    soundId: plan.sfxId,
    name: plan.name,
    startFrame: actual.startFrame,
    ripple,
  };
}

function commitMotionGraphicPlan(ctx: AgentContext, plan: OpResult, ripple: boolean): OpResult {
  const template = ctx.templates.find((item) => item.id === plan.templateId);
  if (!template) return { error: `template vanished: ${plan.templateId}` };
  const actual = commitPlacement(ctx, plan, commands => commands.addMotionGraphic(template, {
    track: plan.track as string | undefined,
    startFrame: plan.startFrame as number | undefined,
    ripple,
  }), 'The target track did not accept the motion graphic.');
  if ('error' in actual) return actual;
  return {
    ok: true,
    kind: 'motion-graphic',
    templateId: template.id,
    name: template.name,
    track: actual.track,
    startFrame: actual.startFrame,
    ripple,
  };
}

function commitMediaPlan(ctx: AgentContext, plan: OpResult): OpResult {
  const asset = (ctx.getDoc().assets ?? []).find((item) => item.id === plan.assetId);
  if (!asset) return { error: `pool asset vanished: ${String(plan.assetId)}` };
  const placed = typeof plan.durationInFrames === 'number'
    ? { ...asset, durationInFrames: Number(plan.durationInFrames) }
    : asset;
  const actual = commitPlacement(ctx, plan, commands => commands.addMediaItem(placed, {
    track: plan.track as string,
    startFrame: plan.startFrame as number | undefined,
    srcInFrame: plan.srcInFrame as number | undefined,
  }), 'The target track did not accept the clip. Check its lock and media type.');
  if ('error' in actual) return actual;
  return {
    ok: true,
    kind: plan.kind,
    placed: {
      assetId: asset.id,
      itemId: actual.id,
      name: asset.name,
      kind: asset.kind,
      track: actual.track,
      startFrame: actual.startFrame,
      durationInFrames: actual.durationInFrames,
      srcInFrame: actual.srcInFrame,
    },
  };
}

function commitTextPlan(ctx: AgentContext, plan: OpResult, ripple: boolean): OpResult {
  const actual = commitPlacement(ctx, plan, commands => commands.addTextClip({
    track: plan.track as string | undefined,
    startFrame: plan.startFrame as number | undefined,
    durationInFrames: plan.durationInFrames as number | undefined,
    ripple,
    name: plan.name as string | undefined,
    text: plan.text as string | undefined,
    fontSize: plan.fontSize as number | undefined,
    color: plan.color as string | undefined,
    fontWeight: plan.fontWeight as number | undefined,
    align: plan.align as 'left' | 'center' | 'right' | undefined,
  }), 'The target track did not accept the text clip.');
  if ('error' in actual) return actual;
  return {
    ok: true,
    kind: 'text',
    placed: {
      itemId: actual.id,
      name: actual.name,
      text: plan.text,
      track: actual.track,
      startFrame: actual.startFrame,
      durationInFrames: actual.durationInFrames,
      color: plan.color,
      fontSize: plan.fontSize,
    },
    ripple,
  };
}

function commitSolidPlan(ctx: AgentContext, plan: OpResult, ripple: boolean): OpResult {
  const actual = commitPlacement(ctx, plan, commands => commands.addSolidItem({
    track: plan.track as string | undefined,
    startFrame: plan.startFrame as number | undefined,
    durationInFrames: plan.durationInFrames as number | undefined,
    color: plan.color as string | undefined,
    name: plan.name as string | undefined,
    ripple,
  }), 'The target track did not accept the solid clip.');
  if ('error' in actual) return actual;
  return {
    ok: true,
    kind: 'solid',
    placed: {
      itemId: actual.id,
      name: actual.name,
      color: plan.color ?? '#1a1a1a',
      track: actual.track,
      startFrame: actual.startFrame,
      durationInFrames: actual.durationInFrames,
    },
    ripple,
  };
}
