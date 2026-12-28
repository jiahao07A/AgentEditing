import { hasVoiceEdits } from '../transcript/voiceTiming';
import { itemEditOpts, itemWindow, keptSegments } from '../transcript/edit';
import { hasOperationalTranscript } from '../transcript/types';
import { clipPeakVolume } from '../editor/keyframes';
import { timelineItemAssetId } from '../editor/mediaAssetUsage';
import { audibleTranscriptSegments } from '../editor/audioTranscriptGuard';
import type { UseExportWorkflowOptions } from './exportWorkflowTypes';
import { captionOverlayVisible, timelineTrackIds, type TimelineItem, type TimelineState } from '../editor/types';
import { canPreviewTextEdit } from '../components/preview/previewTextEdit';

/** Reuse playback's kept ranges so cuts and word deletions survive interchange. */
export function transcriptSegments(
  item: TimelineItem,
  fps: number,
): ReturnType<typeof keptSegments> | null {
  if (item.kind !== 'audio' || !hasOperationalTranscript(item) || !hasVoiceEdits(item)) return null;
  return keptSegments(item.transcript, new Set(item.deletedWordIdx ?? []), fps, item.startFrame, {
    ...itemEditOpts(item),
    window: itemWindow(item),
  });
}

// Null means continuous playback. An empty array is an intentionally
// silent empty window, even if the editor retains a one-frame placeholder.
export function interchangeSegments(item: TimelineItem, state: TimelineState) {
  if (item.kind !== 'audio' || !hasOperationalTranscript(item)) return null;
  if (itemWindow(item)?.durFrames === 0) return [];
  const segments = transcriptSegments(item, state.fps);
  if (!segments) return null;
  const assets = state.assets ?? [];
  const id = timelineItemAssetId(item, assets);
  const duration = id ? assets.find(asset => asset.id === id)?.durationInFrames : undefined;
  return audibleTranscriptSegments(segments, {
    durationInFrames: item.durationInFrames,
    deletedWordCount: item.deletedWordIdx?.length ?? 0,
    sourceDurationInFrames: duration && duration > 0 ? duration : undefined,
  });
}

export function exportSilent(item: TimelineItem, muted: boolean) {
  return muted || clipPeakVolume(item) === 0;
}

/** Prepare a renderable view without changing the source tracks or the original sequence extent. */
export function nleExportState<T extends TimelineState>(state: T, includeHiddenTracks = false): T {
  // Interchange exports do not render subtitle overlays. Unused subtitle
  // references must never enter the export preflight.
  const tracks = { ...state.tracks };
  const hidden = new Set<string>();
  for (const [id, track] of Object.entries(tracks)) {
    if (track?.hidden && !includeHiddenTracks) {
      hidden.add(id);
      delete tracks[id];
    } else if (track?.hidden || track?.captions) {
      tracks[id] = { ...track, ...(track.hidden ? { hidden: false } : {}), captions: null };
    }
  }
  // The separate CC switch hides editable titles even when hidden tracks are included.
  const captionsOff = !captionOverlayVisible(state);
  const items = state.items.filter(item => !hidden.has(item.track) && !(captionsOff && canPreviewTextEdit(item)));
  if (items.length === state.items.length && !hidden.size) return { ...state, tracks, captions: null };
  const visibleIds = new Set(items.map(item => item.id));
  return {
    ...state, tracks, items, captions: null,
    transitions: state.transitions?.filter(t => visibleIds.has(t.outgoingItemId) && visibleIds.has(t.incomingItemId)),
    trackOrder: timelineTrackIds(state).filter(id => !hidden.has(id)),
  };
}

/** Render a selected animation on its timeline canvas, independently of timeline overlays. */
export function standaloneMotionGraphicState(state: TimelineState, item: TimelineItem): TimelineState {
  const { fps, width, height, fit, assets, fxDefs } = state;
  return {
    fps, width, height, fit, assets, fxDefs,
    items: [{ ...item, startFrame: 0 }],
    trackOrder: [item.track],
    tracks: { [item.track]: { ...state.tracks?.[item.track], hidden: false, captions: null } },
    selectedId: null,
    captions: null,
    // CC also controls the visibility of authored title graphics in TimelineComposition.
    captionsHidden: false,
  };
}

export function nleMotionGraphics(state: TimelineState, includeHiddenTracks = false) {
  return nleExportState(state, includeHiddenTracks).items.filter(item => item.kind === 'motion-graphic' && !item.src);
}

/** Blob preparation and readability checks must traverse the same timeline graph. */
export function workflowMediaSnapshot(options: UseExportWorkflowOptions) {
  const { project, state, timelineId, tab, includeHiddenTracks } = options;
  const forInterchange = tab === 'xml' || tab === 'mg';
  if (!project) return forInterchange ? nleExportState(state, includeHiddenTracks) : state;
  return {
    ...project,
    activeTimelineId: timelineId ?? project.activeTimelineId,
    timelines: forInterchange
      ? project.timelines.map(timeline => nleExportState(timeline, includeHiddenTracks))
      : project.timelines,
  };
}
