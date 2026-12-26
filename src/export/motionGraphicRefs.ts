import { version as reactVersion } from 'react';
import { VERSION as remotionVersion } from 'remotion/version';
import type { TimelineItem, TimelineState } from '../editor/types';

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
    .join(',')}}`;
}

// Synchronous, non-security file identity for both browser and desktop serialization.
function hashRenderIdentity(value: string): string {
  let a = 5381;
  let b = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    a = (Math.imul(a, 33) + unit) | 0;
    b = Math.imul(b ^ unit, 0x01000193);
  }
  return (a >>> 0).toString(36).padStart(7, '0') + (b >>> 0).toString(36).padStart(7, '0');
}

/** One reusable design can supply many different source windows. */
export function motionGraphicDesignKey(item: TimelineItem, state: TimelineState): string {
  return 'd1-' + hashRenderIdentity(stableJson([
    // JS templates may enumerate nested keys. Reordering the props can
    // change visible text even when the key/value set stays identical.
    reactVersion, remotionVersion, item.code || item.templateId || item.id, JSON.stringify(item.props ?? {}),
    item.sourceRevision, item.width, item.height, item.designDurationInFrames ?? item.durationInFrames,
    state.width, state.height, state.fps, state.fit,
  ]));
}

/** MOVs bake a single source window, including visual overrides but not timeline placement. */
export function motionGraphicRenderKey(item: TimelineItem, state: TimelineState): string {
  return 'v2-' + hashRenderIdentity(stableJson([
    'prores4444-alpha', motionGraphicDesignKey(item, state), item.srcInFrame ?? 0, item.durationInFrames,
    item.transform, item.keyframes, item.filters, item.effects, item.zoom, item.fadeInFrames,
    item.fadeOutFrames, item.backgroundFill, item.backgroundFillStrength, item.playbackRate,
    item.effects?.length ? state.fxDefs : undefined,
  ]));
}

export function motionGraphicRenderFilename(key: string): string {
  return `mg-${key}.mov`;
}
