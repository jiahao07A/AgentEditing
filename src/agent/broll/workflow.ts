import { licensed } from '../../../shared/shared-bins';
import type { AgentContext } from '../context';
import { brollTools as tools } from './owners';
import { sessionTask } from './session';
import { fitEvidence, cutDependencies, sourcePoints } from './evidence';
import { makeDraft } from '../../editor/store';
import { activeTimeline, timelineDuration, type ProjectDoc } from '../../editor/types';
import { placeShared, registerSource, type Placement } from '../../editor/sharedPlacement';
import { revisionOf } from '../external-edit-session';
import { rawFrames } from '../tools/frames-tool';
import {
  assertCurrent,
  assertPlacement,
  canPlace,
  backgroundGaps,
  contextSummary,
  requireTask,
  search,
  verifySources,
  type Evidence,
  type Shot,
  type Task,
} from './task';

type Params = Record<string, unknown>;
const unique = (values: number[]) => [...new Set(values)].sort((a, b) => a - b);

export function points(shot: Pick<Shot, 'from' | 'to' | 'anchor'>, total: number) {
  const { from, to, anchor } = shot;
  return unique([from - 1, from, anchor ?? Math.floor((from + to) / 2), to - 1, to].filter((f) => f >= 0 && f < total));
}

export function batches(frames: number[]) {
  const list = unique(frames);
  return Array.from({ length: Math.ceil(list.length / 8) }, (_, i) => list.slice(i * 8, i * 8 + 8));
}

function planShots(t: Task, input: unknown[]) {
  if (!input.length || input.length > 64) throw Error('每轮需要 1–64 个明确区间');
  const ids = new Set<string>();
  const shots = input
    .map((raw): Shot => {
      const { id, line, from, to, query, anchor, keep, group } = raw as Shot & { keep?: boolean };
      if (
        !id ||
        typeof id !== 'string' ||
        ids.has(id) ||
        typeof line !== 'string' ||
        !line.trim() ||
        (!keep && typeof query !== 'string') ||
        ![from, to].every(Number.isSafeInteger) ||
        from < t.scope.from ||
        to > t.scope.to ||
        to <= from ||
        (anchor !== undefined && (!Number.isSafeInteger(anchor) || anchor < from || anchor >= to)) ||
        (group !== undefined && typeof group !== 'string') ||
        (!keep && !canPlace(t.scope, from, to)) ||
        (t.scope.gaps && !t.scope.gaps.some(([a, b]) => from >= a && to <= b))
      )
        throw Error('镜头编号、原句、动作点或授权范围无效');
      ids.add(id);
      return {
        id,
        line,
        from,
        to,
        query,
        anchor,
        group,
        state: keep ? '保留' : '待补',
        reason: keep ? '保留原画' : '尚未核实',
        candidates: [],
        seen: new Map(),
        samples: new Map(),
        sampled: new Set(),
        failed: new Set(),
        attempts: 0,
        rewrites: 0,
        observations: [],
      };
    })
    .sort((a, b) => a.from - b.from);
  if (shots.some((s, i) => i && s.from < shots[i - 1]!.to)) throw Error('配片区间重叠');
  if (t.scope.replace && (shots.length !== 1 || shots[0]!.from !== t.scope.from || shots[0]!.to !== t.scope.to))
    throw Error('替换必须保留目标镜头的起止位置');
  const gaps = backgroundGaps(activeTimeline(t.base), t.scope.from, t.scope.to);
  for (const [lo, hi] of gaps) {
    let cursor = lo;
    for (const shot of shots) {
      if (shot.to <= lo || shot.from >= hi) continue;
      if (shot.from > cursor) break;
      if (shot.state === '保留') {
        if (!canPlace(t.scope, shot.from, shot.to)) {
          shot.reason = '该段要求保留原画，但没有连续背景';
          shot.state = '拦截';
          cursor = Math.max(cursor, shot.to);
          continue;
        }
        shot.state = '待补';
        shot.query ||= shot.line;
        shot.reason = '缺少连续背景，请补齐画面';
      }
      shot.group = 'continuous-background';
      cursor = Math.max(cursor, shot.to);
    }
    if (cursor < hi && !t.scope.gaps && !t.scope.replace)
      throw Error('缺少连续背景，请覆盖无画面区间 [' + lo + ', ' + hi + ')');
  }
  t.shots = shots;
}

function query(t: Task, b: Params, text: unknown) {
  if (!t.shots.length && !Array.isArray(b.shots)) {
    const offset = Number(b.wordOffset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) throw Error('台词分页位置无效');
    return contextSummary(t, offset);
  }
  if (!t.shots.length) planShots(t, b.shots as unknown[]);
  if (b.shot) {
    const shot = find(t, b);
    if (shot.rewrites || shot.state !== '待补' || typeof text !== 'string') throw Error('该镜头无法继续改写');
    shot.rewrites++;
    shot.query = text;
  }
  const rows = t.shots
    .filter((s) => s.state === '待补' && (!b.shot || b.shot === s.id))
    .map((s) => search(t, s))
    .sort((a, b) => a.total - b.total);
  const offset = Number(b.rowOffset ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0) throw Error('镜头分页位置无效');
  return {
    rows: rows.slice(offset, offset + 3),
    nextRowOffset: offset + 3 < rows.length ? offset + 3 : undefined,
    next: t.scope.images
      ? 'Read any nextRowOffset first with search_media broll:{rowOffset:nextRowOffset}. Process scarce shots first. view_asset_frames broll:{shot,candidate}; verify direction, subject, watermark. No match: search_media with revised query and broll:{shot} once, or edit_item broll:{shot,skip:reason}.'
      : 'Text only. Report leads as unverified. No frames or edits authorized.',
  };
}

function find(t: Task, b: Params) {
  const s = t.shots.find((x) => x.id === b.shot);
  if (!s || s.state === '保留' || s.state === '拦截') throw Error('镜头不存在、已保留或禁止改动');
  assertPlacement(t.scope, s);
  return s;
}

function candidate(s: Shot, b: Params) {
  const c = s.candidates.find((x) => x.key === b.candidate);
  if (!c) throw Error('候选不属于此镜头或已失效');
  return c;
}

function rebuild(t: Task, omit?: Shot) {
  return t.shots.reduce((doc, s) => (s !== omit && s.plan ? placeShared(doc, s.plan) : doc), t.base);
}

export function evidence(result: unknown, frames: number[]): Evidence {
  const r = result as Evidence & { error?: string; sampleCount?: number };
  if (
    !r ||
    r.error ||
    JSON.stringify(r.frames) !== JSON.stringify(frames) ||
    !r.__images?.length ||
    r.__images.some((i) => !i.base64) ||
    (r.sampleCount !== undefined && r.sampleCount !== frames.length)
  )
    throw Error(r?.error || '抽帧不全或时码不符，不能通过');
  return { frames, __images: r.__images, note: r.note };
}

async function sample(t: Task, ctx: AgentContext, doc: ProjectDoc, frames: number[], assetId?: string) {
  const key = JSON.stringify([assetId ?? revisionOf(doc), frames]);
  const cached = t.cache.get(key);
  if (cached) return cached;
  const engine = makeDraft(doc);
  const result = await rawFrames(
    assetId ? 'view_asset_frames' : 'view_timeline_frames',
    { frames, assetId },
    { ...ctx, ...engine },
  );
  const current = requireTask(ctx);
  if (current !== t) throw Error('本次授权已过期');
  const checked = evidence(result, frames);
  if (t.cache.size >= 40) t.cache.delete(t.cache.keys().next().value!);
  t.cache.set(key, checked);
  return checked;
}

async function sourceFrames(t: Task, s: Shot, b: Params, ctx: AgentContext) {
  const c = candidate(s, b);
  if (!c.local && !licensed(c.select)) throw Error('来源许可尚未核对，仅返回文字候选');
  if (!t.scope.images || s.state !== '待补') throw Error('未授权发送画面或镜头已试放');
  const limit = s.rewrites ? 6 : 3;
  const prior = s.seen.get(c.key);
  if (!prior && s.seen.size >= limit) throw Error('本轮看片数量已达上限');
  const { fps } = activeTimeline(t.base);
  const lo = Math.ceil((c.select.inSec - c.select.head) * fps - 1e-6);
  const hi = Math.floor((c.select.outSec + c.select.tail) * fps + 1e-6) - 1;
  const around = b.around;
  const windowStart = Number(b.sourceIn ?? Math.round(c.select.inSec * fps));
  const image = c.source.asset.kind === 'image';
  const frames = image
    ? [0]
    : typeof around === 'number'
      ? unique([around - 1, around, around + 1])
        : sourcePoints(windowStart, s.to - s.from);
  if (
    (!image && (lo > hi || frames.some((f) => !Number.isSafeInteger(f) || f < lo || f > hi))) ||
    (around !== undefined && (!prior || s.sampled.has(c.key)))
  )
    throw Error('动作取样越界或次数已用完');
  await verifySources(t, [c]);
  const { doc, asset } = registerSource(t.base, c.source, c.select);
  const result = await sample(t, ctx, doc, frames, asset.id);
  await verifySources(t, [c]);
  requireTask(ctx);
  const payload = await fitEvidence({
    ...result,
    note: '源帧（按顺序） ' + frames.join(', '),
    candidate: c.key,
    next: 'For another source window repeat with sourceIn. For action sync sample around the action. Then edit_item broll:{shot,candidate,observed,sourceIn?,actionFrame?}.',
  });
  requireTask(ctx);
  if (around !== undefined) s.sampled.add(c.key);
  s.seen.set(c.key, unique([...(prior ?? []), ...frames]));
  s.samples.set(c.key, payload);
  return payload;
}

function trial(t: Task, s: Shot, b: Params, validateOnly: boolean) {
  assertPlacement(t.scope, s);
  const c = candidate(s, b);
  if (
    s.state !== '待补' ||
    !t.scope.propose ||
    !t.scope.images ||
    (!c.local && !t.scope.whole) ||
    !licensed(c.select) ||
    !s.seen.has(c.key) ||
    typeof b.observed !== 'string' ||
    !b.observed.trim()
  )
    throw Error('缺少看片证据、来源许可、提案权限或整片引入权限');
  const context = contextSummary(t);
  if (
    context.timing === 'leads-only' ||
    (context.timing === 'words' && !context.words.some((w) => w.from < s.to && w.to > s.from))
  )
    throw Error('缺少可靠台词时码，该段仅列候选');
  if (s.attempts >= 3) throw Error('该镜头已试放三次');
  const fps = activeTimeline(t.base).fps;
  let sourceIn = Number(b.sourceIn ?? Math.round(c.select.inSec * fps));
  if (s.anchor !== undefined) {
    const action = Number(b.actionFrame);
    if (
      c.source.asset.kind !== 'video' ||
      !Number.isSafeInteger(action) ||
      ![action - 1, action, action + 1].every((f) => s.seen.get(c.key)?.includes(f))
    )
      throw Error('请先按源动作帧前后取样，核对动作顺序');
    sourceIn = action - (s.anchor - s.from);
  }
  if (c.source.asset.kind !== 'image' &&
    !sourcePoints(sourceIn, s.to - s.from).every((f) => s.seen.get(c.key)?.includes(f)))
    throw Error('请先调用 view_asset_frames，传入相同的 shot、candidate 和 sourceIn=' + sourceIn + ' 复查实际源窗');
  if (s.failed.has(c.key + ':' + sourceIn)) throw Error('此源窗已经试放失败');
  if (
    t.shots.some(
      (x) =>
        x.plan &&
        x.plan.source.asset.src === c.source.asset.src &&
        x.plan.sourceIn < sourceIn + s.to - s.from &&
        sourceIn < x.plan.sourceIn + x.to - x.from,
    )
  )
    throw Error('同一源段已分配，请换备选');
  const plan: Placement = {
    project: t.scope.project,
    task: t.id,
    shot: s.id,
    baseline: revisionOf(t.base),
    source: c.source,
    select: c.select,
    from: s.from,
    to: s.to,
    sourceIn,
    reason: b.observed,
    line: s.line,
    itemId: t.scope.replace ?? 'shot-' + crypto.randomUUID(),
    replace: t.scope.replace,
    auto: t.scope.auto,
    group: s.group,
  };
  const old = activeTimeline(t.base).items.find((i) => i.id === plan.replace);
  if (old && old.src === plan.source.asset.src && (old.srcInFrame ?? 0) === sourceIn)
    throw Error('镜头与原画相同，未写入');
  const current = rebuild(t);
  const preview = placeShared(current, plan);
  if (validateOnly) return { valid: true, sourceIn };
  s.sourceProof = s.samples.get(c.key);
  const draft = makeDraft(current);
  draft.commands.placeBroll(plan);
  if (revisionOf(preview) !== revisionOf(draft.getDoc())) throw Error('试放结果与预演不符');
  s.plan = plan;
  s.state = '试放';
  s.attempts++;
  s.reason = plan.reason;
  s.observations.push(plan.reason);
  return {
    itemId: plan.itemId,
    sourceIn,
    from: s.from,
    to: s.to,
    revision: revisionOf(preview),
    muted: true,
    next: 'view_timeline_frames broll:{shot}. Check the baseline against the trial.',
  };
}

async function composite(t: Task, s: Shot, ctx: AgentContext) {
  if (!t.scope.images || s.state !== '试放' || !s.plan) throw Error('没有获准复核的试放');
  const doc = rebuild(t);
  const choices = t.candidates.filter((c) => t.shots.some((x) => x.plan?.select.id === c.select.id));
  await verifySources(t, choices);
  requireTask(ctx);
  const frames = points(s, timelineDuration(activeTimeline(t.base)));
  s.proof = undefined;
  s.cuts = undefined;
  const before = await sample(t, ctx, t.base, frames);
  const after = await sample(t, ctx, doc, frames);
  await verifySources(t, choices);
  requireTask(ctx);
  const plans = t.shots.flatMap((x) => x.plan ? [x.plan] : []);
  const cuts = cutDependencies(s.plan, plans);
  // At a non-overlapping cut only one neighbour can be visible on either side.
  // Include its absence in the review so partial approval can use that exact cut.
  const isolated = cuts.length
    ? await sample(t, ctx, placeShared(t.base, s.plan), frames)
    : undefined;
  const result = await fitEvidence({
    __images: [...before.__images, ...after.__images, ...(isolated?.__images ?? [])],
    frames,
    review: crypto.randomUUID(),
    revision: revisionOf(doc),
    note: '依次为原画、当前试放' + (isolated ? '、仅保留本镜头时的试放。两种切点都要核对' : '') +
      '。每组绝对帧 ' + frames.join(', '),
    next: 'Check all shown variants, crops, subjects, text, arrows and cuts. edit_item broll:{shot,review,passed:boolean,reason}.',
  });
  await verifySources(t, choices);
  requireTask(ctx);
  s.before = before;
  s.after = after;
  s.proof = result.review;
  s.cuts = cuts;
  return result;
}

function judge(s: Shot, b: Params) {
  if (
    !s.plan ||
    s.state !== '试放' ||
    !s.proof ||
    b.review !== s.proof ||
    typeof b.passed !== 'boolean' ||
    typeof b.reason !== 'string' ||
    !b.reason.trim()
  )
    throw Error('没有对应本次试放的合成证据');
  s.reason = b.reason;
  s.observations.push(s.reason);
  if (b.passed) {
    s.plan.reason += ' · ' + s.reason;
    s.state = '已核实';
  } else {
    discardTrial(s);
  }
  return {
    state: s.state,
    next: b.passed
      ? 'Continue to next shot or edit_item broll:{finish:true}.'
      : 'Retry another candidate or source window, up to 2 corrections.',
  };
}

function discardTrial(s: Shot) {
  if (s.state === '拦截' || s.state === '保留') return;
  if (s.plan) {
    const c = s.candidates.find((x) => x.select.id === s.plan!.select.id);
    s.failed.add(c?.key + ':' + s.plan.sourceIn);
  }
  s.plan = undefined;
  s.proof = undefined;
  s.cuts = undefined;
  s.state = '待补';
}

async function finish(t: Task, ctx: AgentContext) {
  for (const s of t.shots)
    if (s.state === '试放' || (s.group && t.shots.some((x) => x.group === s.group && x.state !== '已核实'))) {
      discardTrial(s);
      s.reason = '复核未完成或同组镜头不完整';
    }
  const plans = t.shots.flatMap((s) => (s.plan ? [s.plan] : []));
  for (const plan of plans) assertPlacement(t.scope, plan);
  const stale = t.shots.find((s) => s.plan && cutDependencies(s.plan, plans).some((cut) => !s.cuts?.includes(cut)));
  if (stale) {
    stale.proof = undefined;
    stale.state = '试放';
    return { needsReview: stale.id, next: 'Adjacent cut changed. Call view_timeline_frames for shot ' + stale.id + ', judge it and finish again.' };
  }
  await verifySources(
    t,
    t.candidates.filter((c) => plans.some((p) => p.select.id === c.select.id)),
  );
  requireTask(ctx);
  const selected = rebuild(t);
  assertCurrent(t, ctx.getDoc());
  if (revisionOf(selected) !== revisionOf(t.base)) for (const plan of plans) ctx.commands.placeBroll(plan);
  t.sealed = true;
  t.cache.clear();
  for (const s of t.shots) s.samples.clear();
  t.status = plans.length ? '已提交核实结果，等待工程回读' : '无合格镜头，工程未改动';
  return {
    submitted: plans.length,
    shots: t.shots.map((s) => ({ shot: s.id.slice(0, 48), state: s.state, reason: s.reason.slice(0, 100) })),
    note: 'Only the host can confirm application after save. No more editor tools for this task.',
  };
}

export async function runBrollTool(name: string, args: Params, ctx: AgentContext) {
  let active: Task | undefined;
  try {
    const b = args.broll as Params;
    if (!tools.includes(name) || !b || Array.isArray(b) || typeof b !== 'object')
      throw Error('本轮仅支持四个配片工具，请先用 search_media 的 broll 参数指定素材范围');
    if (name === 'edit_item' && ['adds', 'updates', 'deletes', 'ripple'].some((k) => k in args))
      throw Error('配片不能同时提交普通编辑操作');
    const t = await sessionTask(ctx, name, b);
    if (t.busy) throw Error('请等待上一步完成');
    if (t.calls.length >= 256 && !(name === 'edit_item' && b.finish === true))
      throw Error('本轮调用已达上限，请汇总已核实项');
    t.busy = true;
    active = t;
    t.calls.push(name);
    if (name === 'search_media') return query(t, b, args.query);
    if (name === 'edit_item' && args.validateOnly && (b.finish || b.review || b.skip))
      throw Error('validateOnly 只允许预演镜头，不能提交、复核或跳过');
    if (name === 'edit_item' && b.finish === true) return await finish(t, ctx);
    const s = find(t, b);
    if (name === 'view_asset_frames') return await sourceFrames(t, s, b, ctx);
    if (name === 'view_timeline_frames') return await composite(t, s, ctx);
    if (b.skip && s.state !== '已核实') {
      discardTrial(s);
      s.reason = String(b.skip);
      return { state: s.state };
    }
    if (b.review) return judge(s, b);
    if (t.shots.some((x) => x.state === '试放')) throw Error('请先复核或撤下上一试放');
    return trial(t, s, b, args.validateOnly === true);
  } catch (error) {
    active?.cache.clear();
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (active) {
      active.busy = false;
      active.notify();
    }
  }
}
