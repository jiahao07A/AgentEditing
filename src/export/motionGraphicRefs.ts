import { parse } from '@babel/parser';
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

const mediaComponents = new Set(['Audio', 'Video', 'OffthreadVideo']);
const nativeMedia = (name: unknown) => name === 'audio' || name === 'video';
const audioChecks = new WeakMap<TimelineItem, { code: string; result: boolean }>();

function referencesMedia(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(referencesMedia);
  const node = value as {
    type?: string;
    name?: string | { name?: string };
    arguments?: { type: string; value?: unknown }[];
  };
  // Include aliases (const Sound = Audio), but not JSX text, strings or comments.
  if (node.type === 'Identifier' && typeof node.name === 'string' && mediaComponents.has(node.name)) return true;
  if (node.type === 'JSXOpeningElement' && typeof node.name === 'object') {
    const name = node.name.name;
    if (nativeMedia(name) || (name && mediaComponents.has(name))) return true;
  }
  if (node.type === 'CallExpression' && node.arguments?.[0]?.type === 'StringLiteral'
      && nativeMedia(node.arguments[0].value)) return true;
  return Object.values(node).some(referencesMedia);
}

/** Inspect JSX without running it. Preflight and MOV reuse must agree on the same source. */
export function mayContainGraphicAudio(item: TimelineItem): boolean {
  const code = item.code ?? '';
  if (!/[Aa]udio|[Vv]ideo|\\u/.test(code)) return false;
  const cached = audioChecks.get(item);
  if (cached?.code === code) return cached.result;
  let result: boolean;
  try {
    result = referencesMedia(parse(code, { sourceType: 'module', plugins: ['jsx'], attachComment: false }).program);
  } catch {
    // A legacy snippet that cannot be inspected must not silently share a muted MOV.
    result = true;
  }
  audioChecks.set(item, { code, result });
  return result;
}

/** MOVs bake a single source window, including media overrides but not timeline placement. */
export function motionGraphicRenderKey(item: TimelineItem, state: TimelineState): string {
  // Keep existing references for unmuted and purely visual designs. A muted
  // render cannot share the same file as the version containing sound.
  const muted = state.tracks?.[item.track]?.muted && mayContainGraphicAudio(item);
  return 'v2-' + hashRenderIdentity(stableJson([
    'prores4444-alpha', motionGraphicDesignKey(item, state), item.srcInFrame ?? 0, item.durationInFrames,
    item.transform, item.keyframes, item.filters, item.effects, item.zoom, item.fadeInFrames,
    item.fadeOutFrames, item.backgroundFill, item.backgroundFillStrength, item.playbackRate,
    item.effects?.length ? state.fxDefs : undefined,
    ...(muted ? ['muted'] : []),
  ]));
}

export function motionGraphicRenderFilename(key: string): string {
  return `mg-${key}.mov`;
}
