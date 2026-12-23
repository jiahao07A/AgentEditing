import { emptyBins, licensed, type SharedBins } from '../../../shared/shared-bins';
import { activeTimeline, timelineDuration } from '../../editor/types';
import { folderPath } from '../../media/mediaPoolFormat';
import { readBins, inspectSources } from '../../media/shared/client';
import { loadAgentSettings, sharedMediaAccess } from '../settings/agentSettings';
import { revisionOf } from '../external-edit-session';
import type { AgentContext } from '../context';
import { authorize, requireTask, revoke, taskFor, type Scope } from './task';
import { previewRequest, readOnlyRequest, requestedRange, requestedSource, requestedSelects, requestedTarget } from './intent';
import { revokedOwner, bindBroll } from './owners';

type Args = Record<string, unknown>;
const pending = new Set<string>();
const names = (value: unknown): string[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((name) => typeof name !== 'string' || !name.trim()))
    throw Error('请提供精选名称列表');
  return value;
};

function session(ctx: AgentContext) {
  const project = ctx.getProjectId?.();
  const owner = ctx.brollOwner;
  if (!project || !owner || owner.signal?.aborted) throw Error('请连接并绑定目标工程，在当前编辑会话内使用共享素材');
  return { project, owner };
}

export function folderSelects(bins: SharedBins, input: unknown) {
  if (typeof input !== 'string' || !input.trim()) throw Error('请指定共享夹名称或完整路径');
  const path = input.trim().replace(/\s*\/\s*/g, '/');
  if (path === '/') return bins.selects.filter((s) => !s.archived);
  const matches = bins.folders.filter(
    (f) => folderPath(f, bins.folders) === path || (!path.includes('/') && f.name === path),
  );
  if (matches.length !== 1) throw Error(matches.length ? '共享夹重名，请提供完整路径' : '共享夹不存在，未切换来源');
  const folder = matches[0]!;
  return bins.selects.filter((s) => !s.archived && s.folder === folder.id);
}

function access() {
  const value = sharedMediaAccess(loadAgentSettings().sharedMedia);
  if (value === 'off') throw Error('共享访问已关闭。请在 Agent 设置的「共享素材访问」中选择允许的范围。');
  return value;
}

function checkedFolder(request: string | undefined, supplied: unknown) {
  const named = requestedSource(request ?? '');
  if (!named) {
    if (supplied !== undefined) throw Error('请仅使用用户指定的共享夹，未提供夹名时限本工程');
    return;
  }
  if (
    supplied !== undefined &&
    (typeof supplied !== 'string' || supplied.trim().replace(/\s*\/\s*/g, '/') !== named.folder)
  )
    throw Error('请仅使用用户指定的共享夹');
  return named.folder;
}

/** Plain catalog lookup for any Skill. It neither creates a draft nor locks this run into B-roll. */
export async function searchShared(ctx: AgentContext, args: Args) {
  const { owner } = session(ctx);
  const policy = access();
  const bins = await readBins();
  const query = String(args.query ?? '')
    .trim()
    .toLowerCase();
  const selects = folderSelects(bins, checkedFolder(owner.request, args.sharedFolder));
  const limits = requestedSelects(owner.request ?? '');
  const excluded = new Set(limits.excluded);
  const excludedSources = new Set(selects.filter((s) => limits.sources.includes(s.name)).map((s) => s.source));
  const sources = new Map(bins.sources.map((s) => [s.id, s]));
  const hits = selects.flatMap((s) => {
    if ((limits.required && s.name !== limits.required) || excluded.has(s.name) || excludedSources.has(s.source)) return [];
    const source = sources.get(s.source);
    if (
      !source ||
      (query !== '*' && ![s.name, s.tags, s.purpose, source.asset.name].join(' ').toLowerCase().includes(query))
    )
      return [];
    return [{ s, source }];
  });
  const top = hits.slice(0, Math.min(8, Math.max(1, Number(args.limit) || 8)));
  const status = await inspectSources(top.map(({ source }) => source.asset.src));
  if (owner.signal?.aborted || access() !== policy) throw Error('共享素材授权已变化');
  return {
    total: hits.length,
    folder: args.sharedFolder,
    shared: top.map(({ s, source }) => ({
      name: s.name,
      tags: s.tags,
      purpose: s.purpose,
      kind: source.asset.kind,
      inSec: s.inSec,
      outSec: s.outSec,
      available: status[source.asset.src]?.stamp === source.stamp,
      licensed: licensed(s),
    })),
    note: 'Shared previews are not project asset IDs. For B-roll use search_media with broll.folder and broll.use.',
  };
}

function targetItem(ctx: AgentContext, target: unknown) {
  if (target === undefined) return;
  const tl = activeTimeline(ctx.getDoc());
  const items = tl.items.filter((i) => i.broll);
  const matches =
    target === 'last'
      ? items.filter((i) => i.startFrame === Math.max(...items.map((x) => x.startFrame)))
      : items.filter((i) =>
          target === 'selected' ? i.id === tl.selectedId : i.id === target || i.broll!.shot === target,
        );
  if (matches.length !== 1) throw Error('不能唯一定位要替换的补画面，请指定镜头编号或选中该片段');
  return matches[0];
}

/** The model can narrow a session, never set its approval mode, owner or media privileges. */
export async function sessionTask(ctx: AgentContext, name: string, b: Args) {
  const { project, owner } = session(ctx);
  if (b.task !== undefined) throw Error('配片沿用当前会话，请省略自定义任务编号');
  const previous = taskFor(project);
  if (previous?.owner === owner.id) {
    const task = requireTask(ctx);
    if (b.folder !== undefined && b.folder !== task.scope.folder) throw Error('本轮来源已固定，不能切换共享夹');
    return task;
  }
  if (name !== 'search_media') throw Error('请先在当前会话调用 search_media 获取配片上下文');
  if (pending.has(project)) throw Error('正在读取配片上下文，请等待当前调用完成');
  if (previous?.busy || (previous?.sealed && !previous.submitted && previous.shots.some((s) => s.plan)))
    throw Error('请先处理当前配片草案');
  if (previous && previous.owner !== owner.id && previous.scope.external && !previous.sealed && !previous.aborted)
    throw Error('已有外部配片会话，请先结束该会话');
  if (revokedOwner(owner.id)) throw Error('本次会话授权已撤回');
  const base = ctx.getDoc();
  if (revisionOf(owner.live()) !== revisionOf(base)) throw Error('工程已修改或草案包含其他编辑，请另起一轮配片');
  pending.add(project);
  try {
    const tl = activeTimeline(base);
    const wanted = requestedTarget(owner.request ?? '');
    const replace = targetItem(ctx, wanted);
    if (b.replace !== undefined && (!replace || replace.id !== targetItem(ctx, b.replace)?.id))
      throw Error('只允许替换用户明确指定的镜头');
    const follow = b.onlyGaps === true || !!replace;
    const request = owner.request ?? '';
    if (!request.trim()) throw Error('当前会话缺少用户原始指令，请重新绑定本轮范围');
    const range = requestedRange(request, tl.fps);
    const inherit = follow && previous && previous.base.activeTimelineId === base.activeTimelineId &&
      previous.scope.external === owner.external && !/只用本工程|仅用本工程/.test(request) &&
      /补空缺|补上轮|只换|替换|换掉/.test(request);
    const named = requestedSource(owner.request ?? '');
    const inherited = inherit && !named ? previous.scope : undefined;
    const folder = inherited ? inherited.folder : checkedFolder(owner.request, b.folder);
    if (inherited && b.folder !== undefined && b.folder !== folder) throw Error('不能扩大上轮素材范围');
    const use =
      b.use ??
      named?.use ??
      inherited?.use ?? (folder === undefined ? 'project' : 'only');
    if ((named ?? inherited)?.use === 'only' && use !== 'only') throw Error('本轮只允许使用指定的共享夹');
    if (
      typeof use !== 'string' ||
      !['project', 'only', 'prefer'].includes(use) ||
      (use === 'project' && folder !== undefined)
    )
      throw Error('请明确使用工程素材、只用共享夹或优先共享夹');
    const policy = use === 'project' ? undefined : access();
    const bins = policy ? await readBins() : emptyBins();
    const selected = policy ? folderSelects(bins, folder) : [];
    const limits = requestedSelects(request);
    if (limits.required && b.required !== undefined && limits.required !== b.required)
      throw Error('不能改变必用精选');
    const localPins = use === 'only' ? [] : base.assets.flatMap((a) =>
      a.sharedSource ? [a.sharedSource.selection] : []);
    const available = [...new Map([...selected, ...localPins].map((s) => [s.id, s])).values()];
    const exact = (value: unknown) => {
      const matches = available.filter((s) => s.name === value);
      if (matches.length !== 1) throw Error('请核对精选名称，名称需要在指定夹内唯一');
      return matches[0]!;
    };
    const gaps =
      b.onlyGaps === true && inherit
        ? previous.shots.filter((s) => s.state === '待补').map((s) => [s.from, s.to] as [number, number])
        : undefined;
    if (gaps && previous) {
      const reference = previous.submitted ? previous.afterRevision : revisionOf(previous.base);
      if (reference !== revisionOf(base)) throw Error('上轮后工程已改变，不能按旧时码补片');
    }
    if (b.onlyGaps === true && !gaps?.length) throw Error('当前会话没有可继续补片的缺口');
    const from = replace?.startFrame ?? b.from ?? range?.from ?? 0;
    const to = replace ? replace.startFrame + replace.durationInFrames : (b.to ?? range?.to ?? timelineDuration(tl));
    if (typeof from !== 'number' || typeof to !== 'number') throw Error('需要时间线起止帧');
    if (range && (from < range.from || to > range.to || range.from >= range.to))
      throw Error('不能超出用户指定的时间范围');
    if (range && range.spans.some((s) => s.keep && s.from < to && s.to > from) && replace)
      throw Error('该镜头位于用户要求保留的时间范围');
    if (/仅补|只补/.test(request) && /缺口|空缺/.test(request) && !gaps) throw Error('请仅补上轮空缺');
    const settings = loadAgentSettings();
    const images = policy !== 'text' && owner.canSeeImages !== false && b.textOnly !== true;
    const readOnly =
      owner.readOnly ||
      (!owner.external && settings.planMode) ||
      b.readOnly === true ||
      readOnlyRequest(request);
    const scope: Scope = {
      project,
      from,
      to,
      external: owner.external,
      replace: replace?.id,
      gaps,
      spans: range?.spans,
      auto:
        ctx.getApprovalMode?.() === 'auto' &&
        b.manual !== true &&
        !readOnly && !previewRequest(request),
      use: use as Scope['use'],
      folder: folder as string | undefined,
      access: policy,
      ids: selected.map((s) => s.id),
      images,
      propose: !readOnly,
      whole: policy === 'edit' && b.previewOnly !== true,
      timedByUser:
        !!replace ||
        (!!gaps && previous?.scope.timedByUser === true) ||
        (b.timedByUser === true && !!range),
      required: limits.required ? exact(limits.required).id : b.required === undefined ? undefined : exact(b.required).id,
      excluded: [...(inherit ? previous.scope.excluded : []), ...[...limits.excluded, ...names(b.exclude)].map((n) => exact(n).id)],
      excludedSources: [
        ...(inherit ? previous.scope.excludedSources : []),
        ...[...limits.sources, ...names(b.excludeSources)].map((n) => {
          const select = exact(n);
          const src = bins.sources.find((s) => s.id === select.source)?.asset.src ??
            base.assets.find((a) => a.sharedSource?.selection.id === select.id)?.src;
          if (!src) throw Error('无法定位要排除的原片');
          return src;
        }),
      ],
    };
    if (owner.external && scope.propose && scope.auto !== (ctx.getApprovalMode?.() === 'auto'))
      throw Error('手动预览请使用 manual 编辑会话');
    if (policy && access() !== policy) throw Error('共享权限已变化');
    const task = await authorize(scope, base, bins, owner);
    bindBroll(owner.id);
    try {
      return requireTask(ctx);
    } catch (error) {
      if (task === taskFor(project)) revoke(project);
      throw error;
    }
  } finally {
    pending.delete(project);
  }
}
