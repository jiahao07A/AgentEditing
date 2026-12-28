import { licensed, newSelect, type SharedBins, type Select, type SharedSource } from '../../../shared/shared-bins';
import { resolveCaptionWords } from '../../captions/resolve';
import { activeTimeline, captionTrackEntries, timelineDuration, type ProjectDoc } from '../../editor/types';
import { compatible, type Placement } from '../../editor/sharedPlacement';
import { inspectSources, readBins } from '../../media/shared/client';
import { revisionOf } from '../external-edit-session';
import type { AgentContext } from '../context';
import { isBrollProposal, type Proposal } from '../proposal';
import { revokeOwner, revokedOwner } from './owners';
import { loadAgentSettings, sharedMediaAccess, type SharedMediaAccess } from '../settings/agentSettings';

export interface Scope {
  project: string;
  from: number;
  to: number;
  auto: boolean;
  external: boolean;
  use: 'only' | 'prefer' | 'project';
  ids: string[];
  folder?: string;
  access?: SharedMediaAccess;
  images: boolean;
  propose: boolean;
  whole: boolean;
  replace?: string;
  excluded: string[];
  excludedSources: string[];
  required?: string;
  timedByUser?: boolean;
  gaps?: [number, number][];
  spans?: import('./intent').RequestedSpan[];
}

export function canPlace(scope: Scope, from: number, to: number) {
  if (from < scope.from || to > scope.to || to <= from ||
      ![from, to].every(Number.isSafeInteger)) return false;
  if (scope.gaps && !scope.gaps.some(([a, b]) => a <= from && to <= b)) return false;
  const spans = scope.spans;
  return !spans || (spans.some((s) => !s.keep && s.from <= from && to <= s.to) &&
    !spans.some((s) => s.keep && from < s.to && s.from < to));
}

export function assertPlacement(scope: Scope, plan: Pick<Placement, 'from' | 'to'>) {
  if (!canPlace(scope, plan.from, plan.to)) throw Error('不允许改动保留区间或超出本轮授权');
}

export interface Candidate {
  key: string;
  select: Select;
  source: SharedSource;
  local: boolean;
  used: boolean;
}

export interface Evidence {
  frames: number[];
  __images: { frame: number; base64: string }[];
  note: string;
}

export interface Shot {
  id: string;
  from: number;
  to: number;
  line: string;
  query: string;
  anchor?: number;
  group?: string;
  state: '保留' | '待补' | '试放' | '已核实' | '拦截' | '已应用' | '未批准';
  reason: string;
  candidates: Candidate[];
  seen: Map<string, number[]>;
  sourceProof?: Evidence;
  samples: Map<string, Evidence>;
  sampled: Set<string>;
  failed: Set<string>;
  rewrites: number;
  attempts: number;
  plan?: Placement;
  before?: Evidence;
  after?: Evidence;
  proof?: string;
  cuts?: string[];
  observations: string[];
}

export interface Task {
  id: string;
  scope: Scope;
  revision: number;
  base: ProjectDoc;
  owner: string;
  /** Original user input for re-proposing this in-memory draft, never model-generated tool arguments. */
  request?: string;
  busy: boolean;
  status: string;
  candidates: Candidate[];
  shots: Shot[];
  calls: string[];
  cache: Map<string, Evidence>;
  sealed: boolean;
  aborted: boolean;
  version?: string;
  retryVersion?: string;
  afterRevision?: string;
  submitted?: boolean;
  notify: () => void;
}

const tasks = new Map<string, Task>();
const listeners = new Map<string, Set<() => void>>();
export function subscribeTask(project: string, callback: () => void) {
  const set = listeners.get(project) ?? new Set();
  listeners.set(project, set);
  set.add(callback);
  return () => {
    set.delete(callback);
    if (!set.size) listeners.delete(project);
  };
}
function changed(project: string) {
  listeners.get(project)?.forEach((f) => f());
}
export function cancelOwner(project: string, id: string) {
  const task = taskFor(project);
  if (task?.owner === id && !task.submitted) revoke(project);
}

export function taskFor(project: string) {
  return tasks.get(project);
}

/** Persisted proposals describe the shots but never restore approval evidence. */
export function brollRestartRequired(project: string, proposal: Proposal, externalSessionId?: string) {
  if (!isBrollProposal(proposal)) return false;
  const task = taskFor(project);
  if (!task || task.owner !== (externalSessionId ?? proposal.agentRunId)
      || task.scope.external !== !!externalSessionId || !task.sealed || task.aborted || task.submitted) return true;
  return proposal.options[0]!.operations.some(op => op.actions.some(action => {
    if (action.type !== 'tl.broll' || action.plan?.project !== project || action.plan.task !== task.id) return true;
    const shot = task.shots.find(s => s.id === action.plan.shot);
    return !shot?.plan || !shot.proof || shot.state !== '已核实' || JSON.stringify(shot.plan) !== JSON.stringify(action.plan);
  }));
}

export function revoke(project: string) {
  const t = tasks.get(project);
  if (t) {
    if (t.owner) revokeOwner(t.owner);
    t.aborted = true;
    t.cache.clear();
    t.status = '已停止，授权已撤回';
    t.notify();
  }
  tasks.delete(project);
  changed(project);
}

export async function authorize(
  scope: Scope,
  base: ProjectDoc,
  bins: SharedBins,
  owner: NonNullable<AgentContext['brollOwner']>,
): Promise<Task> {
  const tl = activeTimeline(base);
  const target = tl.items.find((i) => i.id === scope.replace);
  if (
    scope.replace &&
    (!target?.broll ||
      target.broll.locked ||
      tl.tracks?.[target.track]?.locked ||
      scope.from !== target.startFrame ||
      scope.to !== target.startFrame + target.durationInFrames)
  )
    throw Error('目标补画面已变化、锁定或不在授权范围');
  if (
    ![scope.from, scope.to].every(Number.isSafeInteger) ||
    scope.from < 0 ||
    scope.to <= scope.from ||
    scope.to > timelineDuration(tl)
  )
    throw Error('请指定口播范围');
  const allowed = new Set(scope.ids);
  const sources = new Map(bins.sources.map((s) => [s.id, s]));
  const candidates: Candidate[] = [];
  if (scope.use !== 'project')
    for (const select of bins.selects) {
      const source = sources.get(select.source);
      if (!allowed.has(select.id) || select.archived || !source || source.asset.kind === 'audio') continue;
      candidates.push({
        key: crypto.randomUUID(),
        select,
        source,
        local: false,
        used: tl.items.some((i) => i.src === source.asset.src),
      });
    }
  if (scope.use === 'only' && !candidates.length) throw Error('所选范围没有可用画面，未切换来源');
  if (scope.use !== 'only')
    for (const asset of base.assets) {
      if (!['video', 'image'].includes(asset.kind) || asset.importPending || !asset.src.startsWith('/media/uploads/'))
        continue;
      if (candidates.some((c) => compatible(asset, c.source))) continue;
      const source = { id: asset.id, asset, fps: tl.fps, stamp: '', reference: false };
      // Unattributed local assets may be shown as leads, never silently licensed.
      const select = asset.sharedSource?.selection ?? newSelect(source);
      candidates.push({
        key: crypto.randomUUID(),
        select: { ...select, source: source.id },
        source,
        local: true,
        used: tl.items.some((i) => i.sourceAssetId === asset.id),
      });
    }
  const status = await inspectSources(candidates.map((c) => c.source.asset.src));
  for (const c of candidates)
    if (c.local) {
      const current = status[c.source.asset.src];
      if (current) Object.assign(c.source, current);
    }
  const eligible = candidates.filter(
    (c) =>
      status[c.source.asset.src]?.stamp === c.source.stamp &&
      (!c.local || !c.source.asset.sharedSource || c.source.asset.sharedSource.stamp === c.source.stamp) &&
      !scope.excluded.includes(c.select.id) &&
      !scope.excludedSources.includes(c.source.asset.src),
  );
  if (scope.use === 'only' && !eligible.length) throw Error('所选精选均已离线、换版或被排除，未切换来源');
  if (owner && (owner.signal?.aborted || revokedOwner(owner.id) || revisionOf(owner.live()) !== revisionOf(base)))
    throw Error('任务已停止或工程已改变');
  revoke(scope.project);
  const task: Task = {
    id: crypto.randomUUID(),
    base,
    scope,
    revision: bins.revision,
    busy: false,
    status: '已授权本次任务',
    candidates: eligible,
    shots: [],
    calls: [],
    cache: new Map(),
    sealed: false,
    aborted: false,
    owner: owner.id,
    request: owner.request,
    notify: () => changed(scope.project),
  };
  tasks.set(scope.project, task);
  task.notify();
  return task;
}

export function assertCurrent(t: Task, doc: ProjectDoc) {
  if (t.scope.access && t.scope.access !== sharedMediaAccess(loadAgentSettings().sharedMedia))
    throw Error('共享素材访问权限已变化，请重新发起');
  if (t.aborted || tasks.get(t.scope.project) !== t || revisionOf(t.base) !== revisionOf(doc))
    throw Error('工程、时间线或授权已改变，请重新发起任务');
}

export async function verifySources(t: Task, choices: Candidate[]) {
  if (choices.some((c) => !c.local) && (await readBins()).revision !== t.revision)
    throw Error('共享目录或授权已改变，重新核对后再试');
  const status = await inspectSources(choices.map((c) => c.source.asset.src));
  if (choices.some((c) => status[c.source.asset.src]?.stamp !== c.source.stamp)) throw Error('原片已离线或换版');
}

export function requireTask(ctx: AgentContext) {
  const t = taskFor(ctx.getProjectId?.() ?? '');
  const owner = ctx.brollOwner;
  if (!t || !owner || owner.signal?.aborted || owner.external !== t.scope.external || t.owner !== owner.id || t.sealed)
    throw Error('当前配片会话已结束、已被撤回或与工程不匹配');
  if (owner.external && t.scope.propose && (ctx.getApprovalMode?.() === 'auto') !== t.scope.auto)
    throw Error('外部会话审批模式与本次配片授权不一致');
  assertCurrent(t, owner.live());
  assertCurrent(t, ctx.getDoc());
  return t;
}

export function backgroundGaps(tl: ReturnType<typeof activeTimeline>, from: number, to: number) {
  const gaps: [number, number][] = [];
  let cursor = from;
  const visible = tl.items.filter((i) =>
    ['video', 'image', 'solid', 'sequence'].includes(i.kind) && !tl.tracks?.[i.track]?.hidden &&
    i.transform?.opacity !== 0 && i.startFrame < to && i.startFrame + i.durationInFrames > from);
  for (const i of visible.sort((a, b) => a.startFrame - b.startFrame)) {
    if (cursor < i.startFrame) gaps.push([cursor, i.startFrame]);
    cursor = Math.max(cursor, i.startFrame + i.durationInFrames);
  }
  if (cursor < to) gaps.push([cursor, to]);
  return gaps;
}

export function contextSummary(t: Task, wordOffset?: number) {
  const tl = activeTimeline(t.base);
  const { from, to } = t.scope;
  const captions = captionTrackEntries(tl).find((e) => e.captions?.enabled)?.captions ?? tl.captions;
  const timed = captions ? resolveCaptionWords(captions, tl.items, tl.fps) : [];
  const words = (
    timed.length
      ? timed
      : resolveCaptionWords(
          { enabled: true, template: 'plain', pacing: 'word', sourceMode: 'timeline' },
          tl.items,
          tl.fps,
        )
  )
    .map((w) => ({
      line: w.text,
      from: Math.round((w.start * tl.fps) / 1000),
      to: Math.round((w.end * tl.fps) / 1000),
    }))
    .filter((w) => w.from < to && w.to > from && w.to > w.from && w.line.trim());
  const visual = tl.items.filter(
    (i) =>
      i.startFrame < to &&
      i.startFrame + i.durationInFrames > from &&
      ['video', 'image', 'solid', 'sequence'].includes(i.kind) &&
      !tl.tracks?.[i.track]?.hidden,
  );
  return {
    fps: tl.fps,
    width: tl.width,
    height: tl.height,
    from,
    to,
    words:
      wordOffset === undefined
        ? words
        : words.slice(wordOffset, wordOffset + 100).map((w) => ({ ...w, line: w.line.slice(0, 52) })),
    nextWordOffset: wordOffset !== undefined && wordOffset + 100 < words.length ? wordOffset + 100 : undefined,
    truncated: visual.length > 24,
    existing: visual.slice(0, 24).map((i) => ({
      from: i.startFrame,
      to: i.startFrame + i.durationInFrames,
      kind: i.kind,
      broll: i.broll?.shot,
      ...(i.broll ? { itemId: i.id, line: i.broll.line.slice(0, 60) } : {}),
      locked: i.broll?.locked || tl.tracks?.[i.track]?.locked,
    })),
    noBackground: !visual.length,
    backgroundGaps: backgroundGaps(tl, from, to),
    automatic: t.scope.auto,
    canPropose: t.scope.propose,
    canRegister: t.scope.whole,
    timing: t.scope.replace ? 'fixed' : t.scope.timedByUser ? 'user' : words.length ? 'words' : 'leads-only',
    gaps: t.scope.gaps,
    spans: t.scope.spans,
    replace: t.scope.replace,
    candidates: t.candidates.length,
    canSendFrames: t.scope.images,
    next: 'When nextWordOffset exists, use search_media with broll:{wordOffset:nextWordOffset} first. Then search_media with query and broll:{shots:[{id,line,from,to,query,anchor?,keep?,group?}]}. Cover the range including explicit keep. Only use user-specified frames or timed words. Without reliable timing stop at leads.',
  };
}

function score(c: Candidate, query: string) {
  const text = [c.select.name, c.select.tags, c.select.purpose, c.source.asset.name].join(' ').toLowerCase();
  const terms = query
    .toLowerCase()
    .split(/[\s,，、]+/u)
    .filter(Boolean);
  return terms.reduce(
    (sum, term) => sum + (text.includes(term) ? 8 : [...term].filter((ch) => text.includes(ch)).length / term.length),
    0,
  );
}

export function search(t: Task, shot: Shot) {
  const fps = activeTimeline(t.base).fps;
  const count = shot.to - shot.from;
  const matches = t.candidates
    .filter(
      (c) =>
        (!t.scope.required || t.scope.required === c.select.id) &&
        (c.source.asset.kind === 'image' ||
          (c.select.outSec - c.select.inSec + c.select.head + c.select.tail) * fps >= count - 1e-6),
    )
    .map((c) => ({ c, rank: score(c, shot.query) }))
    .sort(
      (a, b) =>
        Number(licensed(b.c.select)) - Number(licensed(a.c.select)) ||
        Number(a.c.local) - Number(b.c.local) ||
        b.rank - a.rank ||
        Number(a.c.used) - Number(b.c.used),
    );
  const list = matches
    .filter(({ c }) => !shot.seen.has(c.key))
    .slice(0, 8)
    .map((m) => m.c);
  const verified = shot.candidates.filter((c) => shot.seen.has(c.key));
  shot.candidates = [...verified, ...list];
  if (!shot.candidates.length) shot.reason = '无匹配或原片离线';
  return {
    id: shot.id,
    total: matches.length,
    checked: shot.seen.size,
    candidates: list.map((c) => ({
      candidate: c.key,
      name: c.select.name.slice(0, 80),
      tags: c.select.tags.slice(0, 80),
      purpose: c.select.purpose.slice(0, 80),
      used: c.used,
      inSec: c.select.inSec,
      outSec: c.select.outSec,
      head: c.select.head,
      tail: c.select.tail,
      width: c.source.asset.width,
      height: c.source.asset.height,
      licensed: licensed(c.select),
      why: score(c, shot.query) > 0 ? '名称或标签相关，待看片' : '仅技术条件符合，待看片',
    })),
  };
}
