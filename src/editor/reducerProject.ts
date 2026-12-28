import type { MediaAsset, ProjectDoc, Timeline, TimelineItem, TimelineState } from './types';
import { liftMediaFolder, removeMediaFolder } from './mediaFolderDeletion.js';
import { activeTimeline } from './types';
import { fitItemToDuration } from './clipFit';
import { reconcileTransitions } from './transitionReconcile';
import { sequenceGraphError, sequenceReferencesTo } from './sequenceGraph';
import { placeShared } from './sharedPlacement';
import { revisionAfterRelink, sourceRevisionOf, withMediaSourceRevision } from './mediaSourceRevision';
import { isTimelineMediaAssetKind } from './mediaTypes';
import { relinkIdentity, relinkedSourceRevision, sameRelinkSourceBytes, unverifiedSameAddress } from './mediaRelinkIdentity';
import { canonicalizeMediaAsset } from './mediaContentIdentity.js';
import { appendPoolAsset, effectiveSharedSelection, mapTimelineAssetItems, poolAssetsAfterRemoval, preservePoolClips, preserveTimelinePoolIdentity, removeAssetFromTimeline, timelineItemUsesAsset } from './mediaAssetUsage';
import { introducesTrackOverlap } from './trackCollision';
import { restrictedSelection } from '../../shared/shared-bins';
import { newTranscriptGeneration } from '../transcript/identity';
import type { AnyAction, ProjectAction } from './reducerActions';
import { isRelinkableMediaKind, relinkTiming, type RelinkableTimelineItem } from './reducerTimelineHelpers';
import { reduce } from './reducerTimeline';
import { recountAssetDuration, recountDuration, withProjectFrameRate } from './timelineFrameRate';

// ── project reducer (routes per-timeline actions to the active timeline) ───
export const maxOrder = (p: ProjectDoc) => p.timelines.reduce((m, t) => Math.max(m, t.order), -1);
const isProjectAction = (a: { type: string }): a is ProjectAction => a.type.startsWith('tl.') || a.type.startsWith('pool.') || a.type.startsWith('design.');

// stamp a per-timeline reducer result back onto its identity (setFullState
// returns a bare TimelineState, so id/name/order must be re-applied).
const stamp = (next: TimelineState, id: string, name: string, order: number): Timeline => {
  const { assets: _derivedAssets, ...persisted } = next;
  return { ...persisted, id, name, order };
};

export function projectReduce(p: ProjectDoc, a: AnyAction): ProjectDoc {
  if (a.type === 'batch') {
    let doc = p;
    for (const entry of a.actions) {
      const next = projectReduce(doc, entry);
      if (a.requireAll && next === doc) return p;
      doc = next;
    }
    return doc;
  }
  if (a.type === 'addAsset') {
    if (p.assets.some((asset) => asset.id === a.asset.id)) return p;
    // Identity from the asset as probed; its duration in the project's frames.
    const asset = recountAssetDuration(withMediaSourceRevision(a.asset), a.durationFps, activeTimeline(p)?.fps);
    return appendPoolAsset(p, asset);
  }
  if (isProjectAction(a)) {
    switch (a.type) {
      case 'tl.create': {
        // The new sequence is empty and runs at the project rate. An agent can build
        // it before the user picks another rate and land it after: it adopts the rate
        // the project has now, so every timeline keeps sharing one.
        const fps = activeTimeline(p)?.fps ?? a.timeline.fps;
        const timeline = a.timeline.fps === fps ? a.timeline : { ...a.timeline, fps };
        const activeTimelineId = a.activate === false ? p.activeTimelineId : timeline.id;
        const next = { ...p, timelines: [...p.timelines, timeline], activeTimelineId };
        return sequenceGraphError(next) ? p : next;
      }
      case 'tl.switch':
        return p.activeTimelineId !== a.id && p.timelines.some((t) => t.id === a.id)
          ? { ...p, activeTimelineId: a.id }
          : p;
      case 'tl.duplicate': {
        const src = p.timelines.find((t) => t.id === a.id);
        if (!src) return p;
        // clone verbatim (item ids stay — timelines never share one items[] array,
        // so ids can't collide; retarget swaps the canvas for long→short).
        const copy: Timeline = {
          ...src, id: a.newId, name: a.name, order: maxOrder(p) + 1, selectedId: null, hidden: false,
          ...(a.retarget ? { width: a.retarget.width, height: a.retarget.height, fit: a.retarget.fit ?? src.fit ?? 'contain' } : {}),
        };
        const next = { ...p, timelines: [...p.timelines, copy], activeTimelineId: a.activate === false ? p.activeTimelineId : copy.id };
        return sequenceGraphError(next) ? p : next;
      }
      case 'tl.delete': {
        if (p.timelines.length <= 1 || sequenceReferencesTo(p, a.id).length > 0) return p;
        const rest = p.timelines.filter((t) => t.id !== a.id);
        if (rest.length === p.timelines.length) return p;
        const fallback = rest.find((t) => !t.hidden) ?? rest[0];
        const activeTimelineId = p.activeTimelineId === a.id ? fallback.id : p.activeTimelineId;
        return { ...p, timelines: rest, activeTimelineId };
      }
      case 'tl.rename':
        return { ...p, timelines: p.timelines.map((t) => (t.id === a.id ? { ...t, name: a.name } : t)) };
      case 'tl.retarget': {
        if (!Number.isFinite(a.width) || !Number.isFinite(a.height)) return p;
        const width = Math.round(a.width);
        const height = Math.round(a.height);
        if (width < 1 || height < 1) return p;
        return { ...p, timelines: p.timelines.map((t) => (t.id === a.id ? { ...t, width, height, fit: a.fit ?? t.fit ?? 'contain' } : t)) };
      }
      case 'tl.setFps':
        return withProjectFrameRate(p, a.fps);
      case 'tl.setHidden': {
        // The last visible timeline cannot be hidden.
        const visible = p.timelines.filter((t) => !t.hidden);
        if (a.hidden && visible.length <= 1 && visible[0]?.id === a.id) return p;
        const timelines = p.timelines.map((t) => (t.id === a.id ? { ...t, hidden: a.hidden } : t));
        // hiding the active timeline: the editor must show something → first visible
        const activeTimelineId =
          a.hidden && p.activeTimelineId === a.id
            ? (timelines.find((t) => !t.hidden)?.id ?? p.activeTimelineId)
            : p.activeTimelineId;
        return { ...p, timelines, activeTimelineId };
      }
      case 'tl.broll':
        return placeShared(p, a.plan);
      case 'tl.setDoc':
        return sequenceGraphError(a.doc) ? p : a.doc; // invalid sequence graphs never enter history
      case 'pool.createFolder':
        if (a.folder.parentId && !p.mediaFolders.some(folder => folder.id === a.folder.parentId)) return p;
        return p.mediaFolders.some((folder) => folder.id === a.folder.id
          || (folder.parentId === a.folder.parentId && folder.name === a.folder.name))
          ? p
          : { ...p, mediaFolders: [...p.mediaFolders, a.folder] };
      case 'pool.renameFolder': {
        const folder = p.mediaFolders.find((item) => item.id === a.id);
        if (!folder || folder.name === a.name || p.mediaFolders.some((item) => item.id !== a.id && item.parentId === folder.parentId && item.name === a.name)) return p;
        return { ...p, mediaFolders: p.mediaFolders.map((item) => item.id === a.id ? { ...item, name: a.name } : item) };
      }
      case 'pool.deleteFolder':
        if (a.mode === 'remove') return removeMediaFolder(p, a.id, a.scope);
        if (a.mode === 'lift') return liftMediaFolder(p, a.id);
        if (!p.mediaFolders.some((folder) => folder.id === a.id)) return p;
        if (p.assets.some((asset) => asset.folderId === a.id) || p.mediaFolders.some((folder) => folder.parentId === a.id)) return p;
        return { ...p, mediaFolders: p.mediaFolders.filter((folder) => folder.id !== a.id) };
      case 'pool.moveAssets': {
        if (a.folderId && !p.mediaFolders.some((folder) => folder.id === a.folderId)) return p;
        const ids = new Set(a.ids);
        if (!p.assets.some((asset) => ids.has(asset.id) && asset.folderId !== a.folderId)) return p;
        return { ...p, assets: p.assets.map((asset) => ids.has(asset.id) ? { ...asset, folderId: a.folderId } : asset) };
      }
      case 'pool.updateAsset': {
        const asset = p.assets.find((item) => item.id === a.id);
        if (!asset || Object.entries(a.patch).every(([key, value]) => asset[key as keyof MediaAsset] === value)) return p;
        const next = { ...asset, ...a.patch };
        const sourceChanged = 'code' in a.patch || 'props' in a.patch;
        const updated = sourceChanged
          ? { ...next, sourceRevision: revisionAfterRelink(asset, { ...next, sourceRevision: undefined }) }
          : next;
        const sources = new Set([asset.src]);
        const timelines = a.patch.name === undefined || a.patch.name === asset.name
          ? p.timelines
          : p.timelines.map((timeline) => mapTimelineAssetItems(
              preserveTimelinePoolIdentity(timeline, p.assets, sources),
              asset,
              p.assets,
              (item) => ({ ...item, sourceAssetId: asset.id, name: a.patch.name! }),
            ));
        return {
          ...p,
          assets: p.assets.map((item) => item.id === a.id ? updated : item),
          timelines,
        };
      }
      case 'pool.setTranscription': {
        // Ingest ASR result → pool asset. Objects (words[]) always
        // differ by identity, so unlike updateAsset we don't early-out on equality.
        const asset = p.assets.find((item) => item.id === a.id);
        if (!asset) return p;
        const patch = 'transcript' in a.patch
          ? {
              ...a.patch,
              ...newTranscriptGeneration(a.patch.transcript ?? []),
              transcriptSourceRevision: a.patch.transcriptSourceRevision ?? sourceRevisionOf(asset),
              transcriptStale: false,
            }
          : a.patch;
        return { ...p, assets: p.assets.map((item) => item.id === a.id ? { ...item, ...patch } : item) };
      }
      case 'pool.relinkAsset': {
        // Relink File / Relink Missing Media updates the pool asset and every clip using its old src.
        const asset = p.assets.find((item) => item.id === a.id);
        if (!asset) return p;
        if (asset.importPending && !a.importProgress) return p;
        if (a.importProgress && !asset.importPending && !asset.src?.startsWith('blob:')) return p;
        if (unverifiedSameAddress(asset, a) && (
          restrictedSelection(asset.sharedSource?.selection) ||
          p.timelines.some(timeline => {
            const restricted = (item: TimelineItem) => restrictedSelection(item.sharedSelect)
              && timelineItemUsesAsset(item, asset, p.assets);
            return timeline.items.some(restricted)
              || timeline.multicamGroups?.some(group => group.angles.some(angle => restricted(angle.source)));
          })
        )) return p;
        if (a.durationInFrames !== undefined
          && (!Number.isFinite(a.durationInFrames) || a.durationInFrames < 1)) return p;
        const replacement = {
          ...asset,
          importPending: a.importPending,
          src: a.src,
          name: a.name ?? asset.name,
          durationInFrames: a.durationInFrames ?? asset.durationInFrames,
          width: a.width ?? asset.width,
          height: a.height ?? asset.height,
          kind: a.kind ?? asset.kind,
          ...relinkIdentity(asset, a, a.importProgress),
          copySourceKey: a.copySourceKey,
          // Exact clocks belong to the old source bytes and must be re-probed.
          sourceTimecode: undefined,
          captureClock: undefined,
        };
        const nextSourceRevision = relinkedSourceRevision(asset, replacement);
        const sourceChanged = nextSourceRevision !== sourceRevisionOf(asset);
        const sharedSource = sameRelinkSourceBytes(asset, a) && asset.sharedSource
          ? (asset.src === a.src ? asset.sharedSource : { ...asset.sharedSource, transferHash: undefined })
          : undefined;
        // A file probed before the project rate changed is counted at durationFps.
        const durationInFrames = a.durationInFrames === undefined
          ? undefined
          : recountDuration(replacement.kind, a.durationInFrames, a.durationFps, activeTimeline(p)?.fps);
        const nextAsset: MediaAsset = {
          ...replacement,
          durationInFrames: durationInFrames ?? asset.durationInFrames,
          sourceRevision: nextSourceRevision,
          sharedSource,
          transcriptStale: sourceChanged && asset.transcript?.length ? true : asset.transcriptStale,
        };
        const usesRelinkedAsset = (item: TimelineItem): boolean => {
          if (item.kind === 'motion-graphic' && item.templateId === a.id) return false;
          return timelineItemUsesAsset(item, asset, p.assets);
        };
        const relinkTimelineItem = (item: TimelineItem): TimelineItem => {
          if (!isRelinkableMediaKind(item.kind)) return item;
          const replacementKind = a.kind && isTimelineMediaAssetKind(a.kind) ? a.kind : item.kind;
          const timing = relinkTiming(item, durationInFrames, replacementKind);
          if (!timing) return item;
          const {
            denoisedSrc: _staleDenoisedSrc,
            denoiseStrength: _staleDenoiseStrength,
            sourceTimecode: _staleSourceTimecode,
            captureClock: _staleCaptureClock,
            ...sourceIndependent
          } = item as RelinkableTimelineItem;
          return fitItemToDuration({
            ...sourceIndependent,
            ...timing,
            sourceAssetId: asset.id,
            src: a.src,
            sourceRevision: nextAsset.sourceRevision,
            sharedSelect: sameRelinkSourceBytes(item.sourceContentHash || item.sourceRevision?.startsWith('source-sha256-') ? item : asset, a)
              ? effectiveSharedSelection(item, asset) : undefined,
            sourceContentHash: nextAsset.sourceContentHash,
            sourceSize: nextAsset.sourceSize,
            sourceModifiedAt: nextAsset.sourceModifiedAt,
            sourceFilename: nextAsset.sourceFilename,
            originalFilePath: nextAsset.originalFilePath,
            name: a.name ?? item.name,
            width: a.width ?? item.width,
            height: a.height ?? item.height,
            kind: replacementKind,
            transcriptStale: sourceChanged && item.transcript?.length ? true : item.transcriptStale,
          });
        };
        const affectedSources = new Set([asset.src, nextAsset.src]);
        const timelines = p.timelines.map((timeline) => {
          const relinked = mapTimelineAssetItems(
            timeline,
            asset,
            p.assets,
            (item) => usesRelinkedAsset(item) ? relinkTimelineItem(item) : item,
          );
          const preserved = nextAsset.src === asset.src && nextAsset.name === asset.name
            ? relinked
            : preserveTimelinePoolIdentity(relinked, p.assets, affectedSources);
          const itemsChanged = relinked.items.some((item, index) => item !== timeline.items[index]);
          if (!itemsChanged || !preserved.transitions?.length) return preserved;
          return {
            ...preserved,
            transitions: reconcileTransitions(preserved.items, preserved.transitions),
          };
        });
        if (timelines.some((timeline, index) => introducesTrackOverlap(p.timelines[index]!, timeline))) return p;
        return {
          ...p,
          assets: p.assets.map((item) => (item.id === a.id ? nextAsset : item)),
          timelines,
        };
      }
      case 'pool.canonicalizeAsset': {
        // A snapshot may predate the master, or contain an older revision of
        // it. Keep the original placement and resolve only its pending source.
        if (a.source) {
          const duplicate = p.assets.find(asset => asset.id === a.duplicateId);
          if (!duplicate || (!duplicate.importPending && !duplicate.src.startsWith('blob:'))) return p;
          const master = p.assets.find(asset => asset.id === a.canonicalId);
          if (!master || master.importPending || master.src !== a.source.src ||
              master.sourceContentHash !== a.source.sourceContentHash) {
            return projectReduce(p, { ...a.source, name: duplicate.name,
              type: 'pool.relinkAsset', id: duplicate.id, importProgress: true });
          }
        }
        return canonicalizeMediaAsset(p, a.duplicateId, a.canonicalId);
      }
      case 'pool.removeAsset': {
        const asset = p.assets.find((item) => item.id === a.id);
        if (!asset) return p;
        if (a.importFailed && !asset.importPending && !asset.src.startsWith('blob:')) return p;
        const sources = new Set([asset.src]);
        return {
          ...p,
          assets: poolAssetsAfterRemoval(p, asset, a.poolOnly === true),
          timelines: a.poolOnly ? preservePoolClips(p, asset)
            : p.timelines.map((timeline) => preserveTimelinePoolIdentity(
                removeAssetFromTimeline(timeline, asset, p.assets), p.assets, sources)),
        };
      }
      // Design style represents the project's brand.
      case 'design.set':
        return { ...p, designStyle: a.style ?? undefined };
      case 'design.patch':
        return { ...p, designStyle: { colors: [], fonts: [], ...p.designStyle, ...a.patch } };
      default:
        return p;
    }
  }
  // per-timeline action → apply to the active timeline only
  const active = activeTimeline(p);
  if (!active) return p;
  // Hang up the asset table (the stamp will be removed again): When cropping, you need to know how much source asset is left.
  const withAssets = { ...active, assets: p.assets };
  const next = reduce(withAssets, a);
  if (next === withAssets) return p;
  const stamped = stamp(next, active.id, active.name, active.order);
  const candidate = { ...p, timelines: p.timelines.map((t) => (t.id === active.id ? stamped : t)) };
  return sequenceGraphError(candidate) ? p : candidate;
}
