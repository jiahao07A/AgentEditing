import { handoffRequest, resolveProgress, runResolveHandoff } from './resolveHandoff';
import { captionsToSrt, captionsToTxt } from '../captions/exportCaptions';
import { nleExportState } from './nleExportPlan';
import type { TimelineItem, TimelineState } from '../editor/types';
import { renderClipMovBlob } from '../media/clipExport';
import { fitExportFilename, sanitizeFileName } from '../media/fileName';
import { createFileNameAllocator } from '../media/importQueue';
import { recordExport } from '../persist/exportHistoryStore';
import {
  exportDestinationFilename,
  exportHistoryDestinationId,
  writeBlobToDestination,
  type ExportDestination,
} from './exportDestination';
import { exportFailureFrom } from './exportFailure';
import { fcpxmlExportWarnings, timelineToFcpxml } from './fcpxml';
import { fcpxmlMediaLocations } from './exportMediaSources';
import { motionGraphicRenderFilename, motionGraphicRenderKey } from './motionGraphicRefs';
import type {
  ExportProgress,
  StateSetter,
  Translate,
  UseExportWorkflowOptions,
} from './exportWorkflowTypes';

interface ArtifactExportContext {
  destination: ExportDestination;
  beginTargetCommit(): void;
  endTargetCommit(): void;
  markTargetCommitted(): void;
  options: UseExportWorkflowOptions;
  setBusy: StateSetter<string | null>;
  setProgress: StateSetter<ExportProgress | null>;
  t: Translate;
}


async function writeArtifactBlob(
  context: ArtifactExportContext,
  destination: ExportDestination,
  filename: string,
  blob: Blob,
  finalTarget: boolean,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  context.beginTargetCommit();
  try {
    await writeBlobToDestination(destination, filename, blob, signal);
    if (finalTarget) context.markTargetCommitted();
    else context.endTargetCommit();
  } catch (error) {
    context.endTargetCommit();
    throw error;
  }
  if (!finalTarget) signal?.throwIfAborted();
}

function frameProgress(context: ArtifactExportContext, index: number, count: number, limit: number) {
  return (processedFrames: number, totalFrames: number) => {
    context.setProgress(current => current ? {
      ...current, processedFrames, totalFrames,
      percent: Math.floor((index + processedFrames / totalFrames) * limit / count),
    } : current);
  };
}

async function exportMgBatch(context: ArtifactExportContext, signal?: AbortSignal): Promise<void> {
  const { mgItems, state } = context.options;
  const allocate = createFileNameAllocator([], fitExportFilename);
  signal?.throwIfAborted();
  for (let index = 0; index < mgItems.length; index++) {
    signal?.throwIfAborted();
    const item = mgItems[index];
    context.setBusy(context.t('渲染 MG {i}/{n} · {name}', { i: index + 1, n: mgItems.length, name: item.name }));
    context.setProgress((current) => current ? {
      ...current,
      phase: 'rendering', processedFrames: undefined, totalFrames: undefined,
      percent: Math.floor((index / mgItems.length) * 95),
      detail: context.t('正在渲染第 {i}/{n} 个动态图层', { i: index + 1, n: mgItems.length }),
    } : current);
    signal?.throwIfAborted();
    const filename = allocate(`${sanitizeFileName(item.name, 'clip')}.mov`);
    const rendered = await renderClipMovBlob(state, item, {
      filename, signal, onFrames: frameProgress(context, index, mgItems.length, 95),
    });
    signal?.throwIfAborted();
    await writeArtifactBlob(
      context,
      context.destination,
      rendered.filename,
      rendered.blob,
      index === mgItems.length - 1,
      signal,
    );
  }
  const destinationId = exportHistoryDestinationId(context.destination);
  void recordExport({
    name: `${mgItems.length} 个 MG · ProRes 4444`,
    format: 'video',
    codec: 'prores',
    createdAt: Date.now(),
    ...(destinationId ? { destinationId } : {}),
  });
}

async function exportSubtitles(context: ArtifactExportContext, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const { subtitleCaptions, subtitleFormat, state, base } = context.options;
  if (!subtitleCaptions) throw new Error(context.t('请先开启字幕'));
  const text = subtitleFormat === 'srt'
    ? captionsToSrt(subtitleCaptions, state.items, state.fps)
    : captionsToTxt(subtitleCaptions, state.items, state.fps);
  signal?.throwIfAborted();
  if (!text) throw new Error(context.t('当前字幕轨没有可导出的内容'));
  const filename = `${base}.${subtitleFormat}`;
  await writeArtifactBlob(
    context,
    context.destination,
    filename,
    new Blob([text], { type: 'text/plain;charset=utf-8' }),
    true,
    signal,
  );
  const destinationId = exportHistoryDestinationId(context.destination);
  const historyName = exportDestinationFilename(context.destination, filename);
  void recordExport({
    name: historyName,
    format: 'subtitles',
    createdAt: Date.now(),
    ...(destinationId ? { destinationId } : {}),
  });
}

function uniqueMgItems(items: TimelineItem[], state: TimelineState): Array<[string, TimelineItem]> {
  return Array.from(new Map(items.map((item) => [motionGraphicRenderKey(item, state), item] as const)).entries());
}

async function renderXmlMgItems(
  context: ArtifactExportContext,
  destination: ExportDestination,
  successfulRenderKeys: string[],
  failedRenderNames: string[],
  signal?: AbortSignal,
): Promise<void> {
  const state = nleExportState(context.options.state, context.options.includeHiddenTracks);
  const items = uniqueMgItems(context.options.mgItems, state);
  signal?.throwIfAborted();
  for (let index = 0; index < items.length; index++) {
    signal?.throwIfAborted();
    const [renderKey, item] = items[index];
    context.setBusy(context.t('渲染 MG {i}/{n} · {name}', { i: index + 1, n: items.length, name: item.name }));
    context.setProgress((current) => current ? {
      ...current,
      phase: 'rendering', processedFrames: undefined, totalFrames: undefined,
      percent: Math.floor((index / items.length) * 90),
      detail: context.t('正在渲染第 {i}/{n} 个动态图层', { i: index + 1, n: items.length }),
    } : current);
    try {
      signal?.throwIfAborted();
      const rendered = await renderClipMovBlob(state, item, {
        filename: motionGraphicRenderFilename(renderKey),
        onFrames: frameProgress(context, index, items.length, 90),
        signal,
      });
      signal?.throwIfAborted();
      await writeArtifactBlob(context, destination, rendered.filename, rendered.blob, false, signal);
      successfulRenderKeys.push(renderKey);
    } catch (error) {
      signal?.throwIfAborted();
      if (exportFailureFrom(error)?.stage === 'destination') throw error;
      failedRenderNames.push(item.name);
    }
  }
  signal?.throwIfAborted();
}

function exportTimeline({ state, project }: UseExportWorkflowOptions) {
  return project?.assets ? { ...state, assets: project.assets } : state;
}

async function writeXml(
  context: ArtifactExportContext,
  destination: ExportDestination,
  keys: string[],
  signal?: AbortSignal,
): Promise<{ filename: string; warnings: string[] }> {
  signal?.throwIfAborted();
  const { projectName, nleFormat, base } = context.options;
  const state = exportTimeline(context.options);
  const visible = nleExportState(state, context.options.includeHiddenTracks);
  const { mediaDir, mediaSources } = await fcpxmlMediaLocations(visible, fetch, signal);
  signal?.throwIfAborted();
  const xml = timelineToFcpxml(state, {
    title: projectName,
    nleFormat,
    motionGraphicRenderKeys: keys,
    includeHiddenTracks: context.options.includeHiddenTracks,
    mediaDir,
    mediaSources,
  });
  signal?.throwIfAborted();
  const suffix = nleFormat === 'fcp_xml_resolve' ? 'resolve' : 'premiere';
  const filename = `${base}-${suffix}.fcpxml`;
  const blob = new Blob([xml], { type: 'application/xml;charset=utf-8' });
  await writeArtifactBlob(context, destination, filename, blob, true, signal);
  return { filename, warnings: fcpxmlExportWarnings(state, mediaSources, {
    includeHiddenTracks: context.options.includeHiddenTracks, motionGraphicRenderKeys: keys,
  }) };
}

async function exportXml(context: ArtifactExportContext, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const destination = context.destination;
  if (context.options.resolve) {
    if (destination.type !== 'desktop-directory') throw new Error(context.t('请先选择工程交接目录'));
    const { projectName, includeHiddenTracks, resolve } = context.options;
    const state = exportTimeline(context.options);
    const request = handoffRequest(state, projectName, destination.grantId, !!includeHiddenTracks, resolve);
    request.projectId = context.options.projectId;
    // Desktop can return a saved package even if the ensuing Resolve assembly is cancelled.
    context.beginTargetCommit();
    let result;
    try {
      result = await runResolveHandoff(request, signal ?? new AbortController().signal, update => {
        context.setProgress(current => current ? resolveProgress(current, update) : current);
      });
    } catch (error) {
      if (signal?.aborted) {
        context.setProgress(current => current ? {
          ...current, detail: undefined, processedFrames: undefined, totalFrames: undefined,
        } : current);
      }
      context.endTargetCommit();
      signal?.throwIfAborted();
      throw error;
    }
    context.markTargetCommitted();
    const destinationId = exportHistoryDestinationId(destination);
    void recordExport({ name: result.folder, format: 'xml', createdAt: Date.now(), ...(destinationId ? { destinationId } : {}) });
    context.setProgress(current => current ? {
      ...current, warnings: result.warnings, resultName: result.folder,
      detail: (result.project ? context.t(result.assemblyIssue === 'retime_review'
        ? '已导入 {project}，变速待核对' : '已装配 {project}', { project: result.project }) : context.t('已生成交接包'))
        + ' · ' + context.t('{native} 段原生动画 · {rendered} 段 MOV', { native: result.native, rendered: result.rendered }),
    } : current);
    return;
  }
  const successfulRenderKeys: string[] = [];
  const failedRenderNames: string[] = [];
  if (context.options.includeMg) {
    await renderXmlMgItems(context, destination, successfulRenderKeys, failedRenderNames, signal);
  }
  signal?.throwIfAborted();
  const { filename, warnings } = await writeXml(context, destination, successfulRenderKeys, signal);
  const destinationId = exportHistoryDestinationId(context.destination);
  const historyName = exportDestinationFilename(context.destination, filename);
  void recordExport({
    name: historyName,
    format: 'xml',
    createdAt: Date.now(),
    ...(destinationId ? { destinationId } : {}),
  });
  if (failedRenderNames.length) {
    warnings.push(context.t('{n} 个动态图层渲染失败，XML 已保留占位', { n: failedRenderNames.length }));
  }
  if (warnings.length) {
    context.setProgress(current => current ? {
      ...current, warnings, detail: context.t('有 {n} 条导出提示', { n: warnings.length }),
    } : current);
  }
}

export function createArtifactExporters(context: ArtifactExportContext) {
  return {
    exportMg: (signal?: AbortSignal) => exportMgBatch(context, signal),
    exportSubtitles: (signal?: AbortSignal) => exportSubtitles(context, signal),
    exportXml: (signal?: AbortSignal) => exportXml(context, signal),
  };
}
