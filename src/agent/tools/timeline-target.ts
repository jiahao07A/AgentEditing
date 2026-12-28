import type { AgentContext } from '../context';
import { activeTimeline, type ProjectDoc, type Timeline } from '../../editor/types';

export class AmbiguousIdError extends Error {}

export function exportTimeline(project: ProjectDoc, requested?: unknown): Timeline {
  const query = typeof requested === 'string' && requested.trim() || project.activeTimelineId;
  let target: Timeline | undefined;
  try {
    target = resolveById(project.timelines, query, 'timeline');
  } catch (error) {
    if (error instanceof AmbiguousIdError) throw new Error('时间线前缀不唯一，请指定完整 ID');
    throw error;
  }
  if (!target) throw new Error(`timeline not found: ${query}`);
  return target;
}

/** A complete ID wins even when a longer ID appears earlier in the document. */
export function resolveIdPrefix(ids: ReadonlySet<string>, query: string, kind: string): string | undefined {
  if (!query) return undefined;
  if (ids.has(query)) return query;
  let match: string | undefined;
  for (const id of ids) {
    if (!id.startsWith(query)) continue;
    if (match) throw new AmbiguousIdError(`ambiguous ${kind} prefix "${query}"; pass the full ID`);
    match = id;
  }
  return match;
}

/** A name/path is a convenience alias. It may not override a complete ID or
 * disambiguate two different objects with the same prefix. */
export function resolveById<T extends { id: string }>(
  items: readonly T[], query: unknown, kind: string, alias?: (item: T) => boolean,
): T | undefined {
  if (typeof query !== 'string' || !query.trim()) return undefined;
  const exact = items.filter(item => item.id === query);
  if (exact.length > 1) throw new AmbiguousIdError(`ambiguous ${kind} ID "${query}"; specify the owning object`);
  if (exact.length === 1) return exact[0];
  let match: T | undefined;
  for (const item of items) {
    if (!item.id.startsWith(query) && !alias?.(item)) continue;
    if (match) throw new AmbiguousIdError(`ambiguous ${kind} "${query}"; pass the full ID`);
    match = item;
  }
  return match;
}

/** Resolve an optional timeline id/prefix without changing the active timeline.
 * The active timeline uses the live editor state so pending edits are included;
 * non-active timelines come from the project document. */
export function resolveTimeline(ctx: AgentContext, timelineId?: string): Timeline {
  const doc = ctx.getDoc();
  if (!timelineId) {
    const live = ctx.getState();
    const active = activeTimeline(doc);
    return {
      ...live,
      id: active.id,
      name: active.name,
      order: active.order,
    };
  }

  const query = timelineId.trim();
  const hit = resolveById(doc.timelines, query, 'timeline');
  if (!hit) throw new Error(`timeline not found: ${timelineId}`);
  return hit;
}

