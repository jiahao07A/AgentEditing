export { TIMELINE_TOOL_SCHEMAS, TIMELINE_TOOL_NAMES } from './schemas/timeline-tools';
import type { AgentContext } from '../context';
import { ASPECT_PRESETS, ratioLabel, type AspectFit, type ProjectDoc, type Timeline } from '../../editor/types';
import { resolveTimelineRenderPlan, sequenceReferenceError, sequenceReferencesTo, type SequenceReference } from '../../editor/sequenceGraph';
import { AmbiguousIdError, resolveById } from './timeline-target';

// manage_timelines — ONE action-based tool, not separate create/switch tools.
// Mutating actions flow through propose→apply via the project-level draft;
// list/switch behave directly.
// `projectId` is omitted because external MCP session targeting is handled elsewhere;
// these tools always operate on the open project.

type Args = Record<string, unknown>;

/** ratio preset OR explicit width/height → canvas dims (null = nothing requested) */
function resolveDims(a: { ratio?: unknown; width?: unknown; height?: unknown }): { width: number; height: number } | null | { error: string } {
  if (a.ratio !== undefined) {
    if (a.width !== undefined || a.height !== undefined) return { error: 'ratio 与 width/height 不能同时指定' };
    const preset = ASPECT_PRESETS.find((p) => p.label === a.ratio);
    return preset ? { width: preset.width, height: preset.height } : { error: `unknown ratio ${a.ratio}（可选 ${ASPECT_PRESETS.map((p) => p.label).join('/')}）` };
  }
  if (a.width === undefined && a.height === undefined) return null;
  if (typeof a.width !== 'number' || typeof a.height !== 'number' || a.width <= 0 || a.height <= 0
      || !Number.isSafeInteger(a.width) || !Number.isSafeInteger(a.height)) return { error: 'width 和 height 必须是正整数' };
  return { width: a.width, height: a.height };
}

function findTimeline(doc: ProjectDoc, id: unknown): Timeline | null {
  return resolveById(doc.timelines, id, 'timeline', t => t.name === id) ?? null;
}

const describe = (t: Timeline, doc: ProjectDoc) => ({
  id: t.id, name: t.name, width: t.width, height: t.height, ratio: ratioLabel(t.width, t.height),
  active: t.id === doc.activeTimelineId, hidden: t.hidden ?? false,
  clips: t.items.length,
  nestedInstances: t.items.filter((item) => item.kind === 'sequence').length,
  durationInFrames: resolveTimelineRenderPlan(doc, t.id).durationInFrames,
});

export async function execTimelineTool(name: string, args: Args, ctx: AgentContext): Promise<unknown> {
  if (name !== 'manage_timelines') return { error: `unknown tool ${name}` };
  try {
    return manageTimelines(args, ctx);
  } catch (error) {
    if (error instanceof AmbiguousIdError) return { error: error.message };
    throw error;
  }
}

function manageTimelines(args: Args, ctx: AgentContext): unknown {
  const doc = ctx.getDoc();
  switch (String(args.action)) {
    case 'list':
      return [...doc.timelines].sort((a, b) => a.order - b.order).map((t) => describe(t, doc));

    case 'create': {
      // one entry from top-level args, or several from `timelines`
      const entries: Args[] = Array.isArray(args.timelines) && args.timelines.length
        ? (args.timelines as Args[])
        : [{ name: args.name, ratio: args.ratio, width: args.width, height: args.height }];
      const plans = [];
      for (const e of entries) {
        if (!e || typeof e !== 'object' || Array.isArray(e)) return { error: '序列参数必须是对象' };
        const dims = resolveDims(e);
        if (dims && 'error' in dims) return dims;
        plans.push({
          name: typeof e.name === 'string' ? e.name : undefined,
          ...(dims ?? {}),
        });
      }
      const createdIds = plans.map((plan, i) => ctx.commands.createTimeline({
        ...plan, activate: i === plans.length - 1 && args.activate !== false,
      }));
      const after = ctx.getDoc();
      return { ok: true, created: createdIds.map((id) => { const t = findTimeline(after, id); return t ? describe(t, after) : id; }) };
    }

    case 'duplicate': {
      const src = findTimeline(doc, args.timelineId);
      if (!src) return { error: `no timeline ${args.timelineId}`, available: doc.timelines.map((t) => ({ id: t.id, name: t.name })) };
      const newId = ctx.commands.duplicateTimeline(src.id, {
        name: typeof args.name === 'string' ? args.name : undefined,
        activate: args.activate !== false,
      });
      const after = ctx.getDoc();
      const copy = findTimeline(after, newId);
      return copy ? { ok: true, duplicated: describe(copy, after) } : { ok: true, duplicated: newId };
    }

    case 'switch': {
      const t = findTimeline(doc, args.timelineId);
      if (!t) return { error: `no timeline ${args.timelineId}`, available: doc.timelines.map((x) => ({ id: x.id, name: x.name })) };
      ctx.commands.switchTimeline(t.id);
      return { ok: true, active: describe(t, ctx.getDoc()) };
    }

    case 'update': {
      const t = findTimeline(doc, args.timelineId === undefined ? doc.activeTimelineId : args.timelineId);
      if (!t) return { error: `no timeline ${args.timelineId}` };
      const dims = resolveDims(args);
      if (dims && 'error' in dims) return dims;
      const changed: string[] = [];
      if (typeof args.name === 'string' && args.name.trim()) {
        ctx.commands.renameTimeline(t.id, args.name.trim());
        changed.push('name');
      }
      const fit = typeof args.fit === 'string' ? (args.fit as AspectFit) : undefined;
      if (dims) {
        ctx.commands.retargetTimeline(t.id, dims.width, dims.height, fit);
        changed.push('canvas');
      } else if (fit) {
        ctx.commands.retargetTimeline(t.id, t.width, t.height, fit); // fit-only change
        changed.push('fit');
      }
      if (typeof args.hidden === 'boolean') {
        ctx.commands.setTimelineHidden(t.id, args.hidden);
        changed.push('hidden');
      }
      if (!changed.length) return { error: 'update 需要 name / ratio / width+height / fit / hidden 至少一项' };
      const after = ctx.getDoc();
      const updated = findTimeline(after, t.id);
      return { ok: true, changed, timeline: updated ? describe(updated, after) : t.id };
    }

    case 'insert': {
      const target = findTimeline(doc, args.timelineId);
      if (!target) return { error: `no timeline ${args.timelineId}`, available: doc.timelines.map((t) => ({ id: t.id, name: t.name })) };
      const owner = findTimeline(doc, doc.activeTimelineId);
      if (!owner) return { error: `no active timeline ${doc.activeTimelineId}` };
      const referenceError = sequenceReferenceError(doc, owner.id, target.id);
      if (referenceError) return { error: referenceError.message, sequenceError: referenceError.toJSON() };
      const addResult = ctx.commands.addSequence(target.id, {
        track: typeof args.track === 'string' ? args.track : undefined,
        startFrame: typeof args.startFrame === 'number' ? Math.max(0, Math.round(args.startFrame)) : undefined,
        sourceStartFrame: typeof args.sourceStartFrame === 'number' ? Math.max(0, Math.round(args.sourceStartFrame)) : undefined,
        sourceDurationInFrames: typeof args.sourceDurationInFrames === 'number' ? Math.max(1, Math.round(args.sourceDurationInFrames)) : undefined,
        playbackRate: typeof args.playbackRate === 'number' ? args.playbackRate : undefined,
      });
      if (!addResult.ok) {
        return {
          error: addResult.error,
          ...(addResult.sequenceError ? { sequenceError: addResult.sequenceError } : {}),
        };
      }
      const itemId = addResult.itemId;
      const instance = ctx.getState().items.find((item) => item.id === itemId);
      return { ok: true, item: instance ?? { id: itemId, timelineId: target.id } };
    }

    case 'delete': {
      const ids = Array.isArray(args.timelineIds) && args.timelineIds.length ? args.timelineIds : [args.timelineId];
      const targets = ids.map(query => ({ query, target: findTimeline(doc, query) }));
      const processed = new Set<string>();
      const deleted: string[] = [];
      const kept: string[] = [];
      const blocked: Array<{ timeline: string; references: SequenceReference[] }> = [];
      for (const { query, target } of targets) {
        if (!target) { kept.push(String(query)); continue; }
        if (processed.has(target.id)) continue;
        processed.add(target.id);
        const cur = ctx.getDoc();
        if (cur.timelines.length <= 1) { kept.push(target.name); continue; } // keep ≥1 (reducer guards too)
        const references = sequenceReferencesTo(cur, target.id);
        if (references.length) { kept.push(target.name); blocked.push({ timeline: target.id, references }); continue; }
        ctx.commands.deleteTimeline(target.id);
        deleted.push(target.name);
      }
      return { ok: deleted.length > 0, deleted, ...(kept.length ? { kept, note: '至少保留一条序列、被嵌套实例引用或未找到的已跳过' } : {}), ...(blocked.length ? { blocked } : {}) };
    }

    default:
      return { error: `unknown action ${args.action}（可选 list/create/duplicate/switch/update/delete/insert）` };
  }
}
