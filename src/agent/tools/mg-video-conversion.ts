import type { AgentContext } from '../context';
import type { MediaAsset, TimelineItem } from '../../editor/types';
import { bakeClipToAlphaWebm, bakeClipToVideo } from '../../media/clipExport';
import { kindOfDescriptor } from '../../../shared/media-kind';
import { fetchRenderJob } from './export-tools';
import { agentExportSignal } from './export-signal';
import { resolveIdPrefix } from './timeline-target';

type Args = Record<string, unknown>;

// Clip kinds that carry transparency worth preserving when baked (MG/vector/text).
const ALPHA_CAPABLE = new Set(['motion-graphic', 'text', 'svg']);

const uid = () => `asset_${crypto.randomUUID()}`;

/** locate the clip to convert: itemId prefix first, else first item referencing assetId. */
function findClip(ctx: AgentContext, args: Args): TimelineItem | null {
  const items = ctx.getState().items;
  const itemId = typeof args.itemId === 'string' ? args.itemId.trim() : '';
  if (args.itemId !== undefined) {
    if (!itemId) return null;
    const id = resolveIdPrefix(new Set(items.map(item => item.id)), itemId, 'item');
    return items.find(item => item.id === id) ?? null;
  }
  const assetId = typeof args.assetId === 'string' ? args.assetId.trim() : '';
  if (assetId) return items.find(it => it.sourceAssetId === assetId || it.templateId === assetId)
    ?? items.find(it => it.src === assetId) ?? null;
  return null;
}

export async function convertClip(args: Args, ctx: AgentContext): Promise<unknown> {
  const signal = agentExportSignal(ctx);
  const cancelled = () => ({ error: 'Conversion cancelled', status: 'cancelled' });
  let pending: Promise<void> | undefined;
  while ((pending = ctx.commands.waitForPendingEdits?.())) await pending;
  if (signal.aborted) return cancelled();
  if (ctx.commands.isMounted?.() === false) return { error: 'The editor was closed before conversion' };
  const item = findClip(ctx, args);
  if (!item) return { error: 'no clip found; pass itemId (preferred) or assetId' };
  if (item.kind === 'audio') return { error: 'audio clips have no video to bake; convert applies to motion-graphic/video/image clips' };

  const state = ctx.getState();
  const replace = args.replace === true;
  if (replace && state.tracks?.[item.track]?.locked) return { error: 'Cannot replace a clip on a locked track' };
  const projectId = ctx.getProjectId?.();
  const timelineId = ctx.getDoc().activeTimelineId;
  const itemSnapshot = JSON.stringify(item);
  const wantAlpha = ALPHA_CAPABLE.has(item.kind) && args.opaque !== true;

  let src: string;
  let transparent = false;
  let fallbackNote: string | undefined;
  try {
    if (wantAlpha) {
      // Transparent path: local ProRes render → e2b VP9-alpha transcode. Fall back to
      // opaque h264 if the sandbox is unavailable/fails, so convert never regresses.
      try {
        src = await bakeClipToAlphaWebm(state, item, signal);
        transparent = true;
      } catch (alphaError) {
        signal.throwIfAborted();
        src = await bakeClipToVideo(state, item, signal);
        fallbackNote = `Transparent VP9-alpha bake unavailable (${alphaError instanceof Error ? alphaError.message : String(alphaError)}); baked OPAQUE h264 instead. Use export_motion_graphic_prores for a transparent .mov.`;
      }
    } else {
      src = await bakeClipToVideo(state, item, signal);
    }
  } catch (e) {
    if (signal.aborted) return cancelled();
    return { error: `render failed: ${e instanceof Error ? e.message : String(e)}` };
  }

  while ((pending = ctx.commands.waitForPendingEdits?.())) await pending;
  if (signal.aborted) return cancelled();
  const live = ctx.getState();
  if (ctx.commands.isMounted?.() === false || ctx.getProjectId?.() !== projectId
      || ctx.getDoc().activeTimelineId !== timelineId || live.fps !== state.fps
      || live.width !== state.width || live.height !== state.height
      || JSON.stringify(live.items.find(clip => clip.id === item.id)) !== itemSnapshot) {
    return { error: 'The project or clip changed during conversion; render again' };
  }
  if (replace && live.tracks?.[item.track]?.locked) return { error: 'Cannot replace a clip on a locked track' };

  const asset: MediaAsset = {
    id: uid(),
    name: `${item.name || 'clip'} (video)`,
    kind: 'video',
    src,
    durationInFrames: item.durationInFrames,
    width: state.width,
    height: state.height,
  };
  if (replace) {
    ctx.commands.batch([
      { type: 'addAsset', asset },
      { type: 'replaceMedia', id: item.id, src },
    ], 'Convert clip to video', true);
  } else ctx.commands.addAsset(asset);
  while ((pending = ctx.commands.waitForPendingEdits?.())) await pending;
  const committed = ctx.getDoc();
  const converted = committed.timelines.find(timeline => timeline.id === timelineId)
    ?.items.find(clip => clip.id === item.id);
  if (!committed.assets.some(entry => entry.id === asset.id)
      || (replace && (converted?.kind !== 'video' || converted.src !== src))) {
    return { error: 'The converted clip could not be saved to the editor' };
  }

  return {
    ok: true, assetId: asset.id, src, name: asset.name, durationInFrames: asset.durationInFrames, replaced: replace,
    transparent,
    codec: transparent ? 'vp9-alpha-webm' : 'h264',
    note: transparent
      ? 'Baked as TRANSPARENT VP9 alpha WebM (composites over other clips).'
      : (fallbackNote ?? 'Baked as OPAQUE h264. For a transparent MG over other clips, pass an MG/text/svg clip (auto VP9-alpha) or use export_motion_graphic_prores (.mov).'),
  };
}

/** Resolve the motion-graphic behind mgAssetId: pool asset, template, or placed clip. */
function resolveMgSource(ctx: AgentContext, q: string): { id: string; name: string; durationInFrames?: number } | null {
  const state = ctx.getState();
  // doc.assets is the authoritative pool; state.assets is only a derived view
  const assets = ctx.getDoc().assets ?? state.assets ?? [];
  const mgAssets = assets.filter(asset => asset.kind === 'motion-graphic');
  const mgItems = state.items.filter(item => item.kind === 'motion-graphic');
  const ids = new Set([...mgAssets, ...ctx.templates].map(source => source.id));
  for (const item of mgItems) {
    ids.add(item.id);
    if (item.templateId) ids.add(item.templateId);
  }
  if (!ids.has(q) && (assets.some(asset => asset.id === q)
    || state.items.some(item => item.id === q || item.templateId === q))) return null;
  const id = resolveIdPrefix(ids, q, 'asset');
  if (!id) return null;
  const asset = mgAssets.find(a => a.id === id);
  if (asset) return { id: asset.id, name: asset.name, durationInFrames: asset.durationInFrames };
  const tpl = ctx.templates.find(t => t.id === id);
  if (tpl) return { id: tpl.id, name: tpl.name, durationInFrames: tpl.durationInFrames };
  const item = mgItems.find(it => it.id === id) ?? mgItems.find(it => it.templateId === id);
  if (item) return { id: item.templateId ?? item.id, name: item.name, durationInFrames: item.durationInFrames };
  return null;
}

// register_converted_video requires mgAssetId and prefers renderId.
// (resolved against the local render-job records once track_export reports complete);
// outputUrl only as a fallback when no renderId is available.
export async function registerConvertedVideo(args: Args, ctx: AgentContext): Promise<unknown> {
  const signal = agentExportSignal(ctx);
  const cancelled = { error: 'Registration cancelled', status: 'cancelled' };
  const projectId = ctx.getProjectId?.();
  const timelineId = ctx.getDoc().activeTimelineId;
  const current = () => ctx.commands.isMounted?.() !== false && projectId === ctx.getProjectId?.()
    && timelineId === ctx.getDoc().activeTimelineId;
  let pending: Promise<void> | undefined;
  while ((pending = ctx.commands.waitForPendingEdits?.())) await pending;
  if (signal.aborted) return cancelled;
  if (!current()) return { error: 'The editor changed before registration' };
  const mgQuery = typeof args.mgAssetId === 'string' ? args.mgAssetId.trim() : '';
  if (!mgQuery) return { error: 'mgAssetId is required (the source motion-graphic asset id)' };
  const mg = resolveMgSource(ctx, mgQuery);
  if (!mg) return { error: `no motion-graphic asset/template/clip matching "${mgQuery}"` };

  // renderId (preferred) → resolve the finished render's output from the local job records.
  let outputUrl = '';
  const renderId = typeof args.renderId === 'string' ? args.renderId.trim() : '';
  if (renderId) {
    const job = await fetchRenderJob(renderId, signal);
    while ((pending = ctx.commands.waitForPendingEdits?.())) await pending;
    if (signal.aborted) return cancelled;
    if (!current() || JSON.stringify(resolveMgSource(ctx, mgQuery)) !== JSON.stringify(mg)) {
      return { error: 'The project or motion graphic changed during the render lookup' };
    }
    if (!('ok' in job)) return { error: job.error };
    const codecKind = job.codec && kindOfDescriptor(`render.${job.codec}`);
    if (codecKind && codecKind !== 'video') {
      return { error: `render is ${codecKind}; a video render is required` };
    }
    if (!job.downloadUrl) {
      return { error: `render ${renderId} is not complete yet (status: ${job.status}); wait with track_export action=wait first, or pass outputUrl as a fallback` };
    }
    outputUrl = job.downloadUrl;
  } else {
    outputUrl = typeof args.outputUrl === 'string' ? args.outputUrl.trim() : '';
    if (!outputUrl) return { error: 'pass renderId (preferred, once track_export reports the render complete) or outputUrl as a fallback' };
    if (!/^(https?:\/\/|\/)/.test(outputUrl)) return { error: 'outputUrl must be a same-origin path (/media/…) or http(s) URL' };
  }
  const outputPath = URL.parse(outputUrl, 'http://localhost')?.pathname;
  if (!outputPath) return { error: 'invalid video output URL' };
  let outputName: string;
  try {
    outputName = decodeURIComponent(outputPath.split('/').at(-1) ?? '');
  } catch {
    return { error: 'invalid video output URL' };
  }
  const outputKind = kindOfDescriptor(outputName);
  if (outputKind && outputKind !== 'video') {
    return { error: `output is ${outputKind}; a video file is required` };
  }

  // deterministic: re-running dedupes to the same video asset (matched by output src).
  const existing = (ctx.getDoc().assets ?? ctx.getState().assets ?? []).find((a) => a.kind === 'video' && a.src === outputUrl);
  if (existing) {
    return { ok: true, assetId: existing.id, videoAssetId: existing.id, mgAssetId: mg.id, name: existing.name, durationInFrames: existing.durationInFrames, deduped: true };
  }

  const dur = typeof args.durationInFrames === 'number' && Number.isFinite(args.durationInFrames) && args.durationInFrames > 0
    ? Math.max(1, Math.round(args.durationInFrames))
    : mg.durationInFrames ?? ctx.getState().fps * 3; // MG length → else 3s placeholder
  const asset: MediaAsset = {
    id: uid(),
    name: (typeof args.name === 'string' && args.name.trim()) || `${mg.name} (video)`,
    kind: 'video',
    src: outputUrl,
    durationInFrames: dur,
  };
  ctx.commands.addAsset(asset);
  while ((pending = ctx.commands.waitForPendingEdits?.())) await pending;
  if (!current() || !ctx.getDoc().assets.some(entry => entry.id === asset.id && entry.src === outputUrl)) {
    return { error: 'The rendered video could not be registered in this editor' };
  }
  return { ok: true, assetId: asset.id, videoAssetId: asset.id, mgAssetId: mg.id, name: asset.name, durationInFrames: dur, next: `Place it with edit_item adds:[{type:"video",assetId:"${asset.id}"}], or delete the MG item and add the video in the same edit_item call to replace it.` };
}
