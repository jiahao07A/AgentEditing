import { motionGraphicRenderFilename, motionGraphicRenderKey } from '../../src/export/motionGraphicRefs.ts';
import { bakedEffect, renderFallback } from './fallback.ts';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { animationSourceFile, graphicAudioWarning, ografPathWarning, type NativeClip } from '../../shared/resolve-handoff.ts';
import type { HandoffManifest, HandoffProgress, HandoffResult, ResolveRequest } from '../../shared/resolve-handoff.ts';
import { ografFrameRate, resolveFrameRate, type OGrafDesign, type OGrafResult } from '../../shared/ograf.ts';
import { sanitizeFileName } from '../../shared/file-name.ts';
import { sourceWindowForTimelineRange } from '../../src/editor/sourceLimit.ts';
import { timelineDuration, timelineTrackIds, type TimelineItem } from '../../src/editor/types.ts';
import { buildLaneOf, fcpxmlExportWarnings, timelineToFcpxml } from '../../src/export/fcpxml.ts';
import { graphicsWithAudio } from '../../src/export/fcpxmlWarnings.ts';
import { nleExportState, nleMotionGraphics, interchangeSegments, exportSilent } from '../../src/export/nleExportPlan.ts';
import { buildOGrafDesign } from '../../src/export/ograf/design.ts';
import { resolveExportDirectoryGrant } from '../export-destinations.ts';
import { linkedMedia } from './linked-media.ts';
import { compileOGraf } from './ograf-compiler.ts';
import { writeCarrier } from './carrier.ts';
import { prepareDirectSources } from './direct.ts';
import { carrier, checkResources, composition, fileDigest, isOGrafPathSupported } from './handoff-files.ts';

export interface HandoffOptions {
  signal: AbortSignal;
  progress: (event: HandoffProgress) => void;
  resources?: string;
  uploads?: string[];
  renderMov?: typeof renderFallback;
}

function asCarrier(item: TimelineItem): TimelineItem {
  return {
    id: item.id, name: 'ae-carrier.mp4', kind: 'video', track: item.track, src: 'file:./' + carrier,
    startFrame: item.startFrame, durationInFrames: item.durationInFrames, volume: 0,
    srcInFrame: item.designDurationInFrames ? item.srcInFrame ?? 0 : 0,
  };
}

async function prepareHandoff(request: ResolveRequest, options: HandoffOptions) {
  const { signal, progress, uploads } = options;
  signal.throwIfAborted();
  const visible = nleExportState(request.state, request.includeHiddenTracks);
  const state = { ...visible, items: visible.items.filter(item => interchangeSegments(item, visible)?.length !== 0) };
  const { width, height, fps } = state;
  if (![width, height].every(n => Number.isInteger(n) && n >= 2 && n <= 8192 && n % 2 === 0)
    || !Number.isFinite(fps) || fps < 1 || fps > 120) throw new Error('达芬奇交接需要偶数画幅和有效帧率');
  if (request.openInResolve && !resolveFrameRate(fps)) throw new Error('当前帧率无法自动装配到达芬奇');
  const title = sanitizeFileName(request.title, 'Timeline').slice(0, 64);
  if (!state.items.length) throw new Error('没有可交接的片段');

  const animations = nleMotionGraphics(state);
  const groups = new Map<string, { design: OGrafDesign; items: TimelineItem[] }>();
  const seen = new Set<string>();
  for (const item of state.items) {
    if (!item.id || seen.has(item.id)) throw new Error('片段标识缺失或重复');
    seen.add(item.id);
    if (!item.src && item.kind !== 'motion-graphic') throw new Error('原生交接暂不支持该片段，请先转换或使用兼容模式：' + item.name);
    if (item.playbackRate !== undefined && (!Number.isFinite(item.playbackRate) || item.playbackRate <= 0)) {
      throw new Error('无效播放速度 ' + item.name);
    }
    if ((item.srcInFrame !== undefined && (!Number.isFinite(item.srcInFrame) || item.srcInFrame < 0))
      || (!item.src && !Number.isSafeInteger(item.srcInFrame ?? 0))) throw new Error('无效源入点 ' + item.name);
    if (!Number.isSafeInteger(item.startFrame) || item.startFrame < 0 ||
      !Number.isSafeInteger(item.durationInFrames) || item.durationInFrames < 1) throw new Error('无效时间区间 ' + item.name);
  }
  for (const item of animations) {
    const design = buildOGrafDesign(item, state);
    const group = groups.get(design.key);
    if (group) group.items.push(item);
    else groups.set(design.key, { design, items: [item] });
  }
  const sources = state.items.flatMap(item => item.src ? [item.src] : []);
  progress({ phase: 'preflight', done: 0, total: sources.length });
  const { mediaSources, links, unresolved } = await linkedMedia(state, uploads, signal);

  signal.throwIfAborted();
  const warnings = fcpxmlExportWarnings(request.state, mediaSources, {
    handoff: true, includeHiddenTracks: request.includeHiddenTracks,
  });
  return { state, title, groups, mediaSources, links, warnings, unresolved };
}

// Clip-level effects can require ProRes even for a native design. Preserve
// the compiler's runtime-only restrictions across both fallback decisions.
function blockedReason(result: OGrafResult, items: TimelineItem[]) {
  if (result.kind === 'blocked') return result.reason;
  if (result.kind === 'native' && result.guardedAccess && items.some(bakedEffect)) {
    return '动态属性需要原生渲染保护，请移除需预渲染的片段特效';
  }
  return undefined;
}

function fallbackReason(result: OGrafResult, item: TimelineItem) {
  return result.kind === 'fallback' ? result.reason : bakedEffect(item);
}

export async function checkHandoffRequest(request: ResolveRequest, options: HandoffOptions) {
  const { mediaSources, groups, unresolved } = await prepareHandoff(request, options);
  const issues = unresolved.map(item => '请重新链接：' + item.name);
  const issueCodes = new Set<string>();
  if (unresolved.length) issueCodes.add('media_unavailable');
  let fallback = 0;
  for (const { design, items } of groups.values()) {
    const result = await compileOGraf(design, options);
    const blocked = blockedReason(result, items);
    if (blocked) {
      issueCodes.add('template_blocked');
      issues.push(items[0].name + '：' + blocked);
      continue;
    }
    for (const item of items) {
      const reason = fallbackReason(result, item);
      if (!reason) continue;
      fallback++;
      if (!request.fallback) issues.push(item.name + '：' + reason);
    }
  }
  if (fallback && !request.fallback) {
    issueCodes.add('fallback_required');
    issues.push('请启用 ProRes 回退或改用兼容模式');
  }
  const embeddedAudio = graphicsWithAudio(request.state, request.includeHiddenTracks).length > 0;
  return { sources: Object.keys(mediaSources).length, designs: groups.size, fallback, issues, issueCodes: [...issueCodes],
    ...(embeddedAudio && { warnings: [graphicAudioWarning] }) };
}

export async function createHandoff(request: ResolveRequest, options: HandoffOptions) {
  const { signal, progress, resources } = options;
  signal.throwIfAborted();
  const grant = resolveExportDirectoryGrant(request.grantId);
  if (!grant) throw new Error('请重新选择达芬奇工程导出目录');
  const { state, title, groups, mediaSources, links, warnings, unresolved } = await prepareHandoff(request, options);
  if (unresolved.length) throw new Error('无法确认原片或时间码，请重新链接：' + unresolved.map(x => x.name).join('、'));
  const { width, height, fps } = state;
  const lane = buildLaneOf(state);
  const folderTitle = !request.direct && groups.size && !isOGrafPathSupported(title) ? 'AgentEditing' : title;
  const root = await mkdtemp(join(grant.directory, folderTitle + '-Resolve-'));
  const manifest: HandoffManifest = {
    version: 2, title, width, height, fps, duration: Math.ceil(timelineDuration(request.state)),
    ...(request.direct && { direct: true }),
    tracks: timelineTrackIds(state).filter(id => state.items.some(item => item.track === id)).map(id => ({
      id, lane: lane(id), muted: !!state.tracks?.[id]?.muted, locked: !!state.tracks?.[id]?.locked,
    })),
    links,
    media: [],
    designs: [], clips: [], fallback: [], files: {},
  };
  const save = async (file: string, content: string | Uint8Array) => {
    signal.throwIfAborted();
    const path = join(root, file);
    await writeFile(path, content, { flag: 'wx', signal });
    manifest.files[file] = await fileDigest(path, signal);
  };
  try {
    const directories = request.direct ? ['motion', 'fallback', 'direct'] : ['motion', 'fallback', 'fusion', 'support'];
    for (const directory of directories) await mkdir(join(root, directory));
    const replacements = new Map<string, TimelineItem>();
    const toPrepare: NativeClip[] = [];
    const pending: { item: TimelineItem; reason: string }[] = [];
    let longest: OGrafDesign | undefined;
    let compiled = 0;
    for (const { design, items } of groups.values()) {
      progress({ phase: 'compile', done: compiled++, total: groups.size });
      const result = await compileOGraf(design, { resources, signal });
      const blocked = blockedReason(result, items);
      if (blocked) throw new Error(items[0].name + '：' + blocked);
      const native = items.filter(item => {
        const reason = fallbackReason(result, item);
        if (reason) pending.push({ item, reason });
        return !reason;
      });
      if (!native.length || result.kind !== 'native') continue;
      const { key, duration } = design;
      await save('motion/' + key + '.ograf', result.bytes);
      if (!request.direct) await save('fusion/' + key + '.comp', composition(key, duration, width, height));
      manifest.designs.push({ key, duration });
      if (!request.direct && (!longest || duration > longest.duration)) longest = design;
      for (const item of native) {
        const clip = asCarrier(item);
        if (!request.direct) replacements.set(item.id, clip);
        const target = request.direct ? toPrepare : manifest.clips;
        target.push({
          id: item.id, key, lane: lane(item.track), start: clip.startFrame, length: clip.durationInFrames,
          sourceIn: clip.srcInFrame ?? 0,
        });
      }
    }
    if (pending.length && !request.fallback) throw new Error('未启用 ProRes 回退：' +
      pending.map(({ item, reason }) => item.name + '（' + reason + '）').join('、'));
    const renderProgress: HandoffOptions['progress'] = pending.length && toPrepare.length
      ? event => progress({ ...event, mixed: true }) : progress;
    const failed: string[] = [];
    for (const [index, { item, reason }] of pending.entries()) {
      signal.throwIfAborted();
      renderProgress({ phase: 'fallback', done: index, total: pending.length });
      const key = motionGraphicRenderKey(item, state);
      const file = 'fallback/' + motionGraphicRenderFilename(key);
      try {
        if (!manifest.files[file]) {
          const destination = join(root, file);
          let last = 0;
          await (options.renderMov ?? renderFallback)(state, item, destination, signal, (done, total) => {
            if (done !== total && Date.now() - last < 400) return;
            last = Date.now();
            renderProgress({ phase: 'fallback', done: index, total: pending.length, frames: { done, total } });
          });
          manifest.files[file] = await fileDigest(destination, signal);
        }
        replacements.set(item.id, { ...asCarrier(item), src: 'file:./' + file, name: item.name, srcInFrame: 0 });
        manifest.fallback.push({ id: item.id, key, reason });
        warnings.push(item.name + '：已转为透明 MOV（' + reason + '）');
      } catch (error) {
        signal.throwIfAborted();
        failed.push(item.name + ' [' + item.id + '] ' + (error instanceof Error ? error.message : '渲染失败'));
      }
    }
    if (failed.length) throw new Error('以下动画渲染失败，交接包未完成：' + failed.join('、'));
    const direct = await prepareDirectSources(root, manifest, toPrepare, signal, renderProgress);
    if (longest) {
      progress({ phase: 'carrier', done: 0, total: 1 });
      await writeCarrier(join(root, carrier), longest, longest.duration, signal);
      manifest.files[carrier] = await fileDigest(join(root, carrier), signal);
    }
    progress({ phase: 'package', done: 0, total: 1 });
    const linkIndex = new Map(links.map(({ path }, index) => [path, index]));
    const fallbackKeys = new Map(manifest.fallback.map(entry => [entry.id, entry.key]));
    for (const item of state.items) {
      const fallback = fallbackKeys.get(item.id);
      const source = direct.get(item.id);
      if (source) {
        const clip = asCarrier(item);
        const sourceIn = (clip.srcInFrame ?? 0) - source.offset;
        replacements.set(item.id, { ...clip, name: item.name, src: 'file:./' + animationSourceFile(source), srcInFrame: sourceIn });
        manifest.media.push({
          id: item.id, name: item.name, kind: 'video', track: lane(item.track) + 1,
          start: item.startFrame, length: item.durationInFrames, sourceIn, sourceOut: sourceIn + item.durationInFrames,
          enabled: true, playbackRate: 1, source,
        });
        continue;
      }
      if (!item.src && !fallback) continue;
      const media = item.src && mediaSources[item.src];
      const link = media ? linkIndex.get(media.originalPath ?? media.path!) : undefined;
      if (link === undefined && !fallback) throw new Error('未找到交接素材 ' + item.name);
      const silent = exportSilent(item, !!state.tracks?.[item.track]?.muted);
      const audio = item.kind === 'audio';
      const windows = interchangeSegments(item, state) ?? [{
        fromFrame: item.startFrame, durFrames: item.durationInFrames, srcStartFrame: fallback ? 0 : item.srcInFrame ?? 0,
        srcEndFrame: fallback ? item.durationInFrames : sourceWindowForTimelineRange(item, 0, item.durationInFrames).endFrame,
        playbackRate: fallback ? 1 : item.playbackRate,
      }];
      for (const window of windows) {
        const entry: HandoffManifest['media'][number] = {
          id: item.id, name: item.name, revision: item.sourceRevision,
          kind: audio ? 'audio' : 'video', track: audio ? -lane(item.track) : lane(item.track) + 1,
          start: window.fromFrame, length: window.durFrames, sourceIn: window.srcStartFrame,
          sourceOut: window.srcEndFrame, playbackRate: window.playbackRate ?? item.playbackRate ?? 1,
          enabled: !audio || !silent, source: fallback ? { fallback } : { link: link! },
        };
        manifest.media.push(entry);
        // Embedded sound has no dedicated source lane. Verify it on whichever
        // audio track Resolve chooses, in addition to the corresponding picture.
        if (item.kind === 'video' && !silent && media && media.streams?.audio) {
          manifest.media.push({ ...entry, kind: 'audio', track: 0 });
        }
      }
    }
    const xml = timelineToFcpxml({ ...state, items: state.items.map(item => replacements.get(item.id) ?? item) }, {
      nleFormat: 'fcp_xml_resolve', mediaSources, title, sequenceFrames: manifest.duration, sequenceRate: ografFrameRate(fps),
    });
    await save('project.fcpxml', xml);
    if (manifest.clips.length && !isOGrafPathSupported(root)) warnings.push(ografPathWarning);
    const result: HandoffResult = {
      folder: root.slice(grant.directory.length).replace(/^[/\\]/, ''), warnings,
      designs: manifest.designs.length, native: manifest.clips.length, rendered: manifest.fallback.length + direct.size,
    };
    await writeFile(join(root, 'manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx', signal });
    await checkResources(root, manifest, signal);
    await writeFile(join(root, 'report.json'), JSON.stringify({ ready: true, ...result }, null, 2), { flag: 'wx', signal });
    return { root, result, manifest };
  } catch (error) {
    await writeFile(join(root, 'report.json'), JSON.stringify({
      ready: false, completed: Object.keys(manifest.files), cancelled: signal.aborted, error: error instanceof Error ? error.message : '交接失败',
    }), { flag: 'wx' }).catch(() => undefined);
    throw error;
  }
}
