// The propose→apply contract. Structural agent edits are
// captured as a PROPOSAL (options → operations), reviewed by the user, then
// committed atomically on approve — the agent never mutates the timeline directly.
// Shape: (Proposal{title,summary,totalImpact,options[]} →
// Option{id,label,recommended,summary,totalImpact,operations[]} →
// Operation{tool,args,action,target,impact,risk,rationale}); we additionally
// carry the store actions per operation so approve can replay them atomically.
import { projectReduce, type AnyAction, type AtomicAction } from '../editor/reduce';
import { hasLockedAssetReferences } from '../editor/mediaAssetUsage';
import { activeTimeline, captionsOnTrack, defaultTrackId, hasLockedClips, timelineTrackIds, trackKind, type ProjectDoc, type TimelineItem, type TimelineState } from '../editor/types';
import { resolveCaptionProjection } from '../captions/resolve';
import type { CaptionsData } from '../captions/types';
import { migrateProjectDoc } from '../persist/projectStore';
import { sameTranscriptTarget } from './proposal-transcript-target';
import { automaticWriteTarget } from './proposal-write-target';

export interface Operation {
  tool: string;
  args: Record<string, unknown>;
  /** store actions this tool produced — replayed on approve (one atomic commit) */
  actions: AnyAction[];
  action: string; // human verb
  target: string; // what it affects
  impact: string; // per-op impact
  /** Consecutive calls collapsed into this review row. */
  callCount?: number;
  rationale?: string;
}

export function isBrollProposal(proposal: Proposal) {
  return proposal.options[0]?.operations.some(op => op.actions.some(a => a.type === 'tl.broll')) ?? false;
}

export interface ProposalOption {
  id: string;
  label: string;
  recommended: boolean;
  summary: string;
  totalImpact: string;
  operations: Operation[];
}

export interface Proposal {
  /** Stable identity for durable proposal events. Omitted only by legacy/external proposals. */
  id?: string;
  title: string;
  summary: string;
  totalImpact: string;
  options: ProposalOption[];
  /** Durable Agent run that produced this proposal. Omitted for legacy/external proposals. */
  agentRunId?: string;
  /** project snapshot at propose time — apply is stale if anything changed */
  baseDoc: ProjectDoc;
  /** draft result — used for the in-player preview */
  resultState: TimelineState;
}

export interface BuiltProposal extends Proposal {
  id: string;
}

// map an agent tool call + the store actions it produced into a display Operation.
const VERB: Record<string, string> = {
  add_motion_graphic: '添加动画',
  create_motion_graphic: '生成动画',
  add_audio: '添加音频',
  update_item_props: '改属性',
  move_item: '移动片段',
  set_item_timing: '改时长/位置',
  duplicate_item: '复制片段',
  remove_item: '删除片段',
  split_item: '切分片段',
  clear_timeline: '清空时间线',
  set_aspect_ratio: '改画面比例',
  set_item_transcript: '挂转写',
  delete_text: '删文字=删视频',
  clean_script: '清理口播',
  edit_captions: '编辑字幕',
  manage_timelines: '管理序列',
  edit_track: '管理轨道',
  manage_media_pool: '整理素材池',
  isolate_voice: '人声隔离',
  apply_script: '改稿应用',
  manage_effects: '特效',
  edit_item: '编辑片段',
  browse_library: '浏览资源库',
};

function targetOf(args: Record<string, unknown>, actions: AnyAction[]): string {
  const name = args.name ?? args.query ?? args.template ?? args.ratio;
  if (typeof name === 'string') return name;
  const id = args.id ?? args.itemId ?? args.timelineId ?? args.targetItemId ?? args.assetId;
  if (typeof id === 'string') return id;
  // fall back to the first added/edited item's or timeline's name
  for (const a of actions) {
    if (a.type === 'add' && a.item?.name) return a.item.name;
    if (a.type === 'tl.create') return a.timeline.name;
    if (a.type === 'tl.duplicate' || a.type === 'tl.rename') return a.name;
  }
  return '时间线';
}

function impactOf(actions: AnyAction[]): string {
  let add = 0, del = 0, mod = 0, addSeq = 0, delSeq = 0;
  for (const a of actions) {
    if (a.type === 'add' || a.type === 'duplicate' || a.type === 'split') add++;
    else if (a.type === 'remove') del++;
    else if (a.type === 'tl.create' || a.type === 'tl.duplicate') addSeq++;
    else if (a.type === 'tl.delete') delSeq++;
    else if (a.type === 'tl.switch') continue; // navigation, not an edit
    else mod++;
  }
  const parts: string[] = [];
  if (addSeq) parts.push(`+${addSeq} 序列`);
  if (delSeq) parts.push(`−${delSeq} 序列`);
  if (add) parts.push(`+${add} 片段`);
  if (del) parts.push(`−${del} 片段`);
  if (mod) parts.push(`${mod} 处改动`);
  return parts.join(' · ') || '无变化';
}

export function shotOperations(tool: string, args: Record<string, unknown>, actions: AnyAction[]): Operation[] {
  if (!actions.some(a => a.type === 'tl.broll')) return [buildOperation(tool, args, actions)];
  return actions.map(a => {
    if (a.type !== 'tl.broll') throw Error('配片不得夹带其他改动');
    const p = a.plan;
    return { tool, args: { shot: p.shot }, actions: [a], action: p.replace ? '替换补画面' : '添加补画面',
      target: p.shot + ' · ' + p.line, impact: p.select.name + ' · 源 f' + p.sourceIn + ' → 时间线 [' +
        p.from + ', ' + p.to + ') · 静音', rationale: p.reason };
  });
}

export function buildOperation(tool: string, args: Record<string, unknown>, actions: AnyAction[]): Operation {
  return {
    tool,
    args,
    actions,
    action: VERB[tool] ?? tool,
    target: targetOf(args, actions),
    impact: impactOf(actions),
    rationale: typeof args.rationale === 'string' ? args.rationale : undefined,
  };
}

function stableArgs(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(stableArgs).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableArgs(record[key])}`).join(',')}}`;
}

/** Group only exact duplicate consecutive calls without changing replay order. */
export function compactOperations(operations: Operation[]): Operation[] {
  const compacted: Operation[] = [];
  for (const operation of operations) {
    const previous = compacted.at(-1);
    if (
      !previous
      || previous.tool !== operation.tool
      || previous.target !== operation.target
      || stableArgs(previous.args) !== stableArgs(operation.args)
    ) {
      compacted.push(operation);
      continue;
    }
    const actions = [...previous.actions, ...operation.actions];
    compacted[compacted.length - 1] = {
      ...operation,
      actions,
      impact: impactOf(actions),
      callCount: (previous.callCount ?? 1) + (operation.callCount ?? 1),
    };
  }
  return compacted;
}

// wrap collected operations into a single-option proposal (operations lacking
// explicit options are auto-wrapped into one recommended option).
export function buildProposal(
  operations: Operation[],
  assistantText: string,
  baseDoc: ProjectDoc,
  resultState: TimelineState,
  agentRunId?: string,
): BuiltProposal {
  const compacted = compactOperations(operations);
  const totalImpact = impactOf(compacted.flatMap((o) => o.actions));
  const summary = assistantText.trim() || `${compacted.length} 项编辑`;
  return {
    id: crypto.randomUUID(),
    title: 'Agent 编辑提案',
    summary,
    totalImpact,
    options: [{ id: 'opt-1', label: '应用全部', recommended: true, summary, totalImpact, operations: compacted }],
    baseDoc,
    resultState,
    ...(agentRunId ? { agentRunId } : {}),
  };
}

/**
 * Stale when the live project no longer matches the snapshot used to build the
 * proposal. In-session, ProjectDoc updates are immutable → reference inequality
 * is enough and cheap. After IDB rehydrate, baseDoc is a deep clone and may have
 * passed migrateProjectDoc (track normalization, etc.), so fall back to
 * structural equality of *normalized* docs.
 */
// ProjectDoc updates are immutable, so a (baseDoc, currentDoc) identity pair
// always yields the same answer. Callers run this per render/per message while
// a proposal is pending — cache to avoid re-migrating + stringifying two full
// docs each time. WeakMap keys never outlive the docs themselves.
const docsDifferCache = new WeakMap<ProjectDoc, WeakMap<ProjectDoc, boolean>>();

export function projectDocsDiffer(baseDoc: ProjectDoc, currentDoc: ProjectDoc): boolean {
  if (baseDoc === currentDoc) return false;
  const cached = docsDifferCache.get(baseDoc)?.get(currentDoc);
  if (cached !== undefined) return cached;
  let result: boolean;
  try {
    const left = migrateProjectDoc(baseDoc) ?? baseDoc;
    const right = migrateProjectDoc(currentDoc) ?? currentDoc;
    result = JSON.stringify(left) !== JSON.stringify(right);
  } catch {
    result = true;
  }
  const byBase = docsDifferCache.get(baseDoc) ?? new WeakMap<ProjectDoc, boolean>();
  byBase.set(currentDoc, result);
  docsDifferCache.set(baseDoc, byBase);
  return result;
}

export function isProposalStale(proposal: Proposal, currentDoc: ProjectDoc): boolean {
  return projectDocsDiffer(proposal.baseDoc, currentDoc);
}

/** Some reducers allocate a fresh array even when the requested ID is absent.
 * Check each operation against the actual selected prefix of the proposal. */
export function hasEditTarget(doc: ProjectDoc, edit: AtomicAction): boolean {
  const timeline = activeTimeline(doc);
  const hasTrack = (id: string) => timelineTrackIds(timeline).includes(id);
  switch (edit.type) {
    case 'addMarker':
      return edit.marker.scope !== 'item' || timeline.items.some(item => item.id === edit.marker.itemId);
    case 'clear':
      return !hasLockedClips(timeline);
    case 'pool.relinkAsset': {
      const asset = doc.assets.find(entry => entry.id === edit.id);
      return !!asset && (edit.importProgress === true || !hasLockedAssetReferences(doc, asset));
    }
    case 'tl.create':
      return !doc.timelines.some(tab => tab.id === edit.timeline.id);
    case 'add':
      return hasTrack(edit.item.track) && trackKind(timeline, edit.item.track) === (edit.item.kind === 'audio' ? 'audio' : 'video');
    case 'move': {
      const item = timeline.items.find(item => item.id === edit.id);
      return !!item && (edit.track === undefined ||
        (hasTrack(edit.track) && trackKind(timeline, edit.track) === (item.kind === 'audio' ? 'audio' : 'video')));
    }
    case 'track.create':
      return !hasTrack(edit.track.id);
    case 'track.delete':
      return edit.tracks.length > 0 && edit.tracks.every(hasTrack);
    case 'track.update':
    case 'track.tighten':
    case 'toggleTrack':
      return hasTrack(edit.track);
    case 'reorderTrackItems':
      return hasTrack(edit.track) && edit.orderedIds.every(id =>
        timeline.items.some(item => item.id === id && item.track === edit.track));
    case 'setCaptions':
    case 'updateCaptions': {
      const id = edit.track ?? defaultTrackId(timeline, 'caption');
      if (id != null && (!hasTrack(id) || trackKind(timeline, id) !== 'caption' || timeline.tracks?.[id]?.locked)) return false;
      return edit.type === 'setCaptions' || !!(id ? captionsOnTrack(timeline, id) : timeline.captions);
    }
  }
  if (edit.type === 'pool.createFolder') {
    return !edit.folder.parentId || doc.mediaFolders.some(folder => folder.id === edit.folder.parentId);
  }
  if (edit.type === 'pool.moveAssets') {
    if (edit.folderId && !doc.mediaFolders.some(folder => folder.id === edit.folderId)) return false;
    const ids = new Set(doc.assets.map(asset => asset.id));
    return edit.ids.length > 0 && edit.ids.every(id => ids.has(id));
  }
  if (edit.type === 'addAsset' && edit.asset.folderId) {
    return doc.mediaFolders.some(folder => folder.id === edit.asset.folderId);
  }
  if (!('id' in edit) || edit.id === null) return true;
  if (edit.type.startsWith('tl.')) return doc.timelines.some(t => t.id === edit.id);
  if (edit.type === 'pool.deleteFolder' || edit.type === 'pool.renameFolder') {
    return doc.mediaFolders.some(folder => folder.id === edit.id);
  }
  if (edit.type.startsWith('pool.')) return doc.assets.some(asset => asset.id === edit.id);
  switch (edit.type) {
    case 'updateMarker':
    case 'removeMarker':
      return !!timeline.markers?.some(marker => marker.id === edit.id);
    case 'setTransition':
    case 'removeTransition':
      return !!timeline.transitions?.some(transition => transition.id === edit.id);
    case 'addTransition':
      return timeline.items.some(item => item.id === edit.incomingItemId);
    default:
      return timeline.items.some(item => item.id === edit.id);
  }
}

function clipTarget(item: TimelineItem) {
  return [item.kind, item.track, item.startFrame, item.durationInFrames, item.srcInFrame ?? 0,
    item.playbackRate ?? 1, item.src, item.sourceAssetId, item.sourceAssetDetached,
    item.sourceRevision, item.sourceContentHash, item.templateId, item.timelineId];
}

// Caption tools build whole override maps even when changing one word or
// style property. Replaying a later map against another base would restore
// unchecked edits. An independent field such as pacing may still change.
function captionTarget(edit: Extract<AtomicAction, { type: 'setCaptions' | 'updateCaptions' }>, doc: ProjectDoc) {
  const timeline = activeTimeline(doc);
  const track = edit.track ?? defaultTrackId(timeline, 'caption');
  const captions = track ? captionsOnTrack(timeline, track) : timeline.captions;
  if (edit.type === 'setCaptions' || !captions) return [track, captions ?? null];
  const keys = Object.keys(edit.patch) as Array<keyof CaptionsData>;
  const values = keys.map(key => captions[key]);
  if (!keys.includes('wordOverrides')) return [track, values];
  const { words, indices, wordRefs } = resolveCaptionProjection(captions, timeline.items, timeline.fps);
  return [track, values, captions.sourceItemId, words, indices, wordRefs];
}

/** Compare just the affected rows. Independent changes (e.g. another clip's
 * transcript) must not invalidate a draft. A removed row is checked in full. */
function changes<T extends { id: string }>(
  before: readonly T[], after: readonly T[], target: (value: T) => unknown,
) {
  if (before === after) return {};
  const originals = new Map(before.map(row => [row.id, row]));
  const changed = new Map<string, unknown>();
  for (const row of after) {
    const original = originals.get(row.id);
    if (!original) changed.set(row.id, ['add', target(row)]);
    else if (original !== row) changed.set(row.id, ['edit', target(original), target(row)]);
    originals.delete(row.id);
  }
  for (const [id, row] of originals) changed.set(id, ['delete', row]);
  return Object.fromEntries(changed);
}

/** IDs alone do not identify media after a relink. A successful reducer can
 * also snap to another time, or ripple into clips outside the reviewed set. */
export function sameReplayTargets(
  edit: AtomicAction, before: ProjectDoc, expected: ProjectDoc, current: ProjectDoc, actual: ProjectDoc,
  automatic = false,
): boolean {
  if (before === current) return true;
  if (automatic && stableArgs(automaticWriteTarget(edit, before)) !== stableArgs(automaticWriteTarget(edit, current))) {
    return false;
  }
  if (!sameTranscriptTarget(edit, before, current)) return false;
  if (edit.type === 'setCaptions' || edit.type === 'updateCaptions') {
    return stableArgs(captionTarget(edit, before)) === stableArgs(captionTarget(edit, current));
  }
  if (edit.type === 'addMarker' && edit.marker.scope === 'item') {
    const anchor = (doc: ProjectDoc) => {
      const timeline = activeTimeline(doc);
      const item = timeline.items.find(candidate => candidate.id === edit.marker.itemId);
      return item && !timeline.tracks?.[item.track]?.locked ? [timeline.fps, clipTarget(item)] : null;
    };
    const original = anchor(before);
    return !!original && stableArgs(original) === stableArgs(anchor(current));
  }
  // setEffects writes a complete stack, so an omitted earlier operation
  // must not be smuggled back in by a later add, update, or removal.
  if (edit.type === 'setEffects') {
    const stack = (doc: ProjectDoc) => activeTimeline(doc).items.find(item => item.id === edit.id)?.effects ?? [];
    if (stableArgs(stack(before)) !== stableArgs(stack(current))) return false;
  }
  if (edit.type === 'tl.delete' || edit.type === 'tl.duplicate') {
    const target = (doc: ProjectDoc) => doc.timelines.find(timeline => timeline.id === edit.id);
    return stableArgs(target(before)) === stableArgs(target(current));
  }
  const pool = edit.type.startsWith('pool.');
  if (pool) {
    const affected = (doc: ProjectDoc, next: ProjectDoc) => [
      changes(doc.assets, next.assets, asset => [asset.kind, asset.src, asset.sourceRevision, asset.sourceContentHash]),
      changes(doc.mediaFolders, next.mediaFolders, folder => folder),
    ];
    if (stableArgs(affected(before, expected)) !== stableArgs(affected(current, actual))) return false;
  }
  if (edit.type === 'add' && edit.item.sourceAssetId) {
    const master = (doc: ProjectDoc) => doc.assets.find(asset => asset.id === edit.item.sourceAssetId);
    const original = master(before);
    const live = master(current);
    if (original && (!live || original.src !== live.src || original.sourceRevision !== live.sourceRevision
      || original.sourceContentHash !== live.sourceContentHash)) return false;
  }
  const impact = (doc: ProjectDoc, next: ProjectDoc) => {
    const timelines = pool ? doc.timelines : [activeTimeline(doc)];
    const byId = new Map(next.timelines.map(timeline => [timeline.id, timeline]));
    return Object.fromEntries(timelines.flatMap(timeline => {
      const updated = byId.get(timeline.id);
      if (!updated || updated === timeline || (updated.items === timeline.items &&
          updated.transitions === timeline.transitions)) return [];
      const clips = changes(timeline.items, updated.items, clipTarget);
      const transitions = changes(timeline.transitions ?? [], updated.transitions ?? [], value => value);
      if (!Object.keys(clips).length && !Object.keys(transitions).length) return [];
      return [[timeline.id, [timeline.fps, clips, transitions]]];
    }));
  };
  return stableArgs(impact(before, expected)) === stableArgs(impact(current, actual));
}

/** Keep the implicit target of each operation even when a prerequisite tab
 * switch or creation was unchecked, or a stale proposal was force-applied. */
export function replayProposalSelection(proposal: Proposal, selected: ReadonlySet<number>, current: ProjectDoc) {
  return replayReviewedOperations(proposal.options[0]!.operations, proposal.baseDoc, current, selected);
}

/** Live application and manual approval must resolve exactly the same targets. */
export function replayReviewedOperations(
  operations: readonly Operation[], base: ProjectDoc, current: ProjectDoc, selected?: ReadonlySet<number>,
) {
  let intended = base;
  let result = current;
  const chosen = operations.filter((_, index) => !selected || selected.has(index));
  if (!chosen.length) throw Error('请至少选择一项操作');
  for (const [index, operation] of operations.entries()) {
    const approved = !selected || selected.has(index);
    for (const action of operation.actions) {
      if (!approved) {
        intended = projectReduce(intended, action);
        continue;
      }
      for (const edit of action.type === 'batch' ? action.actions : [action]) {
        if (!hasEditTarget(result, edit)) throw Error('前置步骤未应用或编辑目标已不存在。');
        // Snapshots include previous operations. Replacing a different input
        // would silently restore unchecked edits or erase newer manual work.
        if ((edit.type === 'tl.setDoc' || edit.type === 'setFullState') && projectDocsDiffer(intended, result)) {
          throw Error('快照依赖的前置步骤或工程内容已变化，请重新生成提案。');
        }
        const relative = !edit.type.startsWith('tl.') && !edit.type.startsWith('pool.')
          && !edit.type.startsWith('design.') && edit.type !== 'addAsset';
        if (relative && intended.activeTimelineId !== result.activeTimelineId) {
          throw Error('前置步骤未应用或当前时间线已变化，请核对目标时间线。');
        }
        const next = projectReduce(result, edit);
        const expected = intended === result ? next : projectReduce(intended, edit);
        if (!sameReplayTargets(edit, intended, expected, result, next, !selected)) {
          throw Error('前置步骤未应用或编辑目标、时间位置已变化，请重新生成提案。');
        }
        if (next === result && ((action.type === 'batch' && action.requireAll)
            || (expected !== intended && edit.type !== 'tl.switch'))) {
          throw Error('前置步骤未应用或目标已变化，无法完成所选修改。');
        }
        intended = expected;
        result = next;
      }
    }
  }
  return { chosen, result };
}

/** Generated files are durable side effects: save assets now, propose only timeline edits. */
export function partitionProposalActions(actions: AnyAction[]): { persistent: AnyAction[]; proposed: AnyAction[] } {
  return {
    persistent: actions.filter((action) => action.type === 'addAsset'),
    proposed: actions.filter((action) => action.type !== 'addAsset'),
  };
}
