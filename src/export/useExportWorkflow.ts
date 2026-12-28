import { workflowMediaSnapshot, nleMotionGraphics } from './nleExportPlan';
import { useRef, useState, useSyncExternalStore } from 'react';
import { useT } from '../i18n/locale';
import { loadExportAutoQaPreference, saveExportAutoQaPreference } from './autoQa';
import { createArtifactExporters } from './artifactExportOperations';
import {
  type BackgroundExportJobSetters,
  type BackgroundExportJob,
  type ExportJobStore,
} from './backgroundExportStore';
import { createExportVerifier } from './exportQaOperation';
import { createExportRunner } from './exportRunOperation';
import {
  ensureExportDestinationWritable,
  exportDestinationErrorMessage,
  exportDestinationTargetPath,
} from './exportDestination';
import type { ExportDestination } from './exportDestination';
import { immutableExportSnapshot } from './exportMediaPlan';
import { exportMediaExtension } from './exportMediaExtension';
import { fitExportFilename } from '../media/fileName';
import { materializeBlobMedia } from './materializeBlobMedia';
import {
  createServerExporter,
  rebindAndResumePersistedServerExport,
  retirePersistedServerExport,
} from './serverExportOperation';
import { createVideoExporter } from './videoExportOperation';
import { useExportDestination } from './useExportDestination';
import type {
  BrowserAbortRef,
  ExportEngineInfo,
  ExportOperationResult,
  ExportEngineReason,
  ExportProgress,
  ExportQaUiState,
  RenderEngine,
  Translate,
  UseExportWorkflowOptions,
  WorkflowOperations,
} from './exportWorkflowTypes';

export type {
  ExportPhase,
  ExportProgress,
  ExportQaUiState,
  ExportTab,
  RenderEngine,
} from './exportWorkflowTypes';

const COMMITTED_EXPORT = Object.freeze({ targetCommitted: true }) satisfies ExportOperationResult;

export function effectiveIncludeMg(
  includeMg: boolean,
  mgItems: ReadonlyArray<unknown>,
): boolean {
  return includeMg && mgItems.length > 0;
}

function createWorkflowOperations(
  options: UseExportWorkflowOptions,
  autoQaEnabled: boolean,
  browserAbortRef: BrowserAbortRef,
  destination: ExportDestination,
  setters: BackgroundExportJobSetters,
  targetPath: string,
  t: Translate,
): WorkflowOperations {
  const verifyCompletedExport = createExportVerifier({ fps: options.fps, state: options.state, t, ...setters });
  const exportServer = createServerExporter({
    autoQaEnabled,
    destination,
    options,
    targetPath,
    t,
    verifyCompletedExport,
    ...setters,
  });
  const artifacts = createArtifactExporters({ destination, options, t, ...setters });
  const exportVideo = createVideoExporter({
    autoQaEnabled,
    browserAbortRef,
    destination,
    exportServerVideo: (signal) => exportServer('video', signal),
    options,
    verifyCompletedExport,
    t,
    ...setters,
  });
  return {
    exportAudio: async (signal) => { await exportServer('audio', signal); return COMMITTED_EXPORT; },
    exportMg: async (signal) => { await artifacts.exportMg(signal); return COMMITTED_EXPORT; },
    exportSubtitles: async (signal) => { await artifacts.exportSubtitles(signal); return COMMITTED_EXPORT; },
    exportVideo: async (signal) => { await exportVideo(signal); return COMMITTED_EXPORT; },
    exportXml: async (signal) => { await artifacts.exportXml(signal); return COMMITTED_EXPORT; },
  };
}

export function exportFilePlan(options: UseExportWorkflowOptions) {
  let suffix: string | undefined;
  switch (options.tab) {
    case 'video': suffix = `.${exportMediaExtension('video', options.codec)}`; break;
    case 'audio': suffix = '.mp3'; break;
    case 'subtitles': suffix = `.${options.subtitleFormat}`; break;
    case 'xml':
      if (!options.resolve) {
        suffix = options.nleFormat === 'fcp_xml_resolve' ? '-resolve.fcpxml' : '-premiere.fcpxml';
      }
      break;
  }
  const outputName = suffix && fitExportFilename(options.base, suffix);
  const base = outputName && suffix ? outputName.slice(0, -suffix.length) : options.base;
  const isXmlPackage = options.tab === 'xml' && effectiveIncludeMg(options.includeMg, options.mgItems);
  const suggestedFilename = isXmlPackage ? undefined : outputName;
  return { base, outputName, suggestedFilename, label: suggestedFilename ?? fitExportFilename(options.base, `-${options.tab}`) };
}

export function suggestedExportFilename(options: UseExportWorkflowOptions): string | undefined {
  return exportFilePlan(options).suggestedFilename;
}

function snapshotWorkflowOptions(options: UseExportWorkflowOptions): UseExportWorkflowOptions {
  const state = immutableExportSnapshot(options.state);
  const mgItems = options.tab === 'xml' || options.tab === 'mg'
    ? nleMotionGraphics(state, options.includeHiddenTracks)
    : [];
  return Object.freeze({
    ...options,
    includeMg: effectiveIncludeMg(options.includeMg, mgItems),
    state,
    ...(options.project ? { project: immutableExportSnapshot(options.project) } : {}),
    subtitleCaptions: immutableExportSnapshot(options.subtitleCaptions),
    mgItems,
  });
}

const EMPTY_WORKFLOW = {
  busy: null,
  clock: 0,
  engineInfo: null,
  engineReason: null,
  error: null,
  failure: null,
  progress: null,
  qa: null,
  renderEngine: 'idle',
} satisfies {
  busy: string | null;
  clock: number;
  engineInfo: ExportEngineInfo | null;
  engineReason: ExportEngineReason;
  error: string | null;
  failure: null;
  progress: ExportProgress | null;
  qa: ExportQaUiState | null;
  renderEngine: RenderEngine;
};
const RECOVERED_SERVER_EXPORT_PREFIX = 'server-export-';

export function initialExportDialogJobId(jobs: readonly BackgroundExportJob[]): string | null {
  // Reopening a finished export should offer a new export, while a render still
  // in progress must retain its progress/cancel controls. Keep failure feedback.
  const active = jobs.findLast((job) => !['completed', 'failed', 'cancelled'].includes(job.progress.phase));
  if (active) return active.id;
  const latest = jobs.at(-1);
  return latest?.progress.phase === 'completed' ? null : latest?.id ?? null;
}

function recoveredServerRenderId(jobId: string | null): string | null {
  return jobId?.startsWith(RECOVERED_SERVER_EXPORT_PREFIX)
    ? jobId.slice(RECOVERED_SERVER_EXPORT_PREFIX.length)
    : null;
}

export function useExportWorkflow(options: UseExportWorkflowOptions, exportJobs: ExportJobStore) {
  const t = useT();
  const initialJobs = exportJobs.getSnapshot().jobs;
  const [viewedJobId, setViewedJobId] = useState<string | null>(() => initialExportDialogJobId(initialJobs));
  const [setupError, setSetupError] = useState<string | null>(null);
  const browserAbortRef = useRef<AbortController | null>(null);
  const [autoQaEnabled, setAutoQaEnabled] = useState(() => loadExportAutoQaPreference().enabled);
  const files = exportFilePlan(options);
  const destinationState = useExportDestination(files.suggestedFilename);
  const jobSnapshot = useSyncExternalStore(exportJobs.subscribe, exportJobs.getSnapshot, exportJobs.getSnapshot);
  const viewedJob = viewedJobId ? jobSnapshot.jobs.find((job) => job.id === viewedJobId) : undefined;
  const state = viewedJob ?? EMPTY_WORKFLOW;

  const run = async () => {
    if (state.busy) return;
    if (state.progress?.phase === 'completed') {
      options.onClose();
      return;
    }
    const retainedRenderId = recoveredServerRenderId(viewedJobId);
    if (retainedRenderId) {
      try {
        const retired = await retirePersistedServerExport(retainedRenderId);
        if (!retired) {
          setSetupError(t('此导出正在由另一个窗口恢复，请稍后重试'));
          return;
        }
      } catch (error) {
        setSetupError(exportDestinationErrorMessage(error, t));
        return;
      }
    }
    let capturedDestination = destinationState.destination;
    if (options.resolve && capturedDestination.type !== 'desktop-directory') {
      try {
        const selected = await destinationState.chooseDestination();
        if (!selected) return;
        capturedDestination = selected;
      } catch (error) {
        setSetupError(exportDestinationErrorMessage(error, t));
        return;
      }
    }
    let targetPath: string;
    try {
      targetPath = exportDestinationTargetPath(capturedDestination, files.label);
    } catch (error) {
      setSetupError(exportDestinationErrorMessage(error, t));
      return;
    }
    setSetupError(null);
    let capturedOptions = snapshotWorkflowOptions({ ...options, base: files.base });
    const mediaPlanSnapshot = workflowMediaSnapshot(capturedOptions);
    // The shared materialization preflight returns only a fully renderable
    // selected-timeline closure; any failed reachable blob rejects before a job.
    try {
      capturedOptions = await materializeBlobMedia(capturedOptions, { mediaPlanSnapshot });
    } catch (error) {
      setSetupError(exportDestinationErrorMessage(error, t));
      return;
    }
    const jobId = exportJobs.start({
      label: files.label,
      targetPath,
      async execute({ signal, setters }) {
        const operations = createWorkflowOperations(
          capturedOptions,
          autoQaEnabled,
          browserAbortRef,
          capturedDestination,
          setters,
          targetPath,
          t,
        );
        const execute = createExportRunner({
          busy: null,
          operations,
          options: capturedOptions,
          prepareDestination: () => ensureExportDestinationWritable(capturedDestination),
          progress: null,
          signal,
          targetPath,
          t,
          ...setters,
        });
        await execute();
      },
    });
    setViewedJobId(jobId);
  };
  const chooseDestination = async () => {
    setSetupError(null);
    try {
      const selected = await destinationState.chooseDestination();
      const renderId = recoveredServerRenderId(viewedJobId);
      if (!selected || !renderId || !viewedJob) return;
      const targetPath = exportDestinationTargetPath(selected, viewedJob.label);
      const jobId = await rebindAndResumePersistedServerExport({
        destination: selected,
        exportJobs,
        renderId,
        t,
        targetPath,
      });
      setViewedJobId(jobId);
    } catch (reason) {
      setSetupError(exportDestinationErrorMessage(reason, t));
    }
  };
  const toggleAutoQa = (enabled: boolean) => {
    setAutoQaEnabled(enabled);
    saveExportAutoQaPreference({ enabled });
  };

  return {
    autoQaEnabled,
    busy: state.busy,
    chooseDestination,
    choosingDestination: destinationState.choosingDestination,
    destination: destinationState.destination,
    engineInfo: state.engineInfo,
    engineReason: state.engineReason,
    cancelExport: () => {
      if (viewedJobId) exportJobs.cancel(viewedJobId);
      browserAbortRef.current?.abort();
    },
    cancelJob: (jobId: string) => { exportJobs.cancel(jobId); },
    clock: state.clock || Date.now(),
    error: state.error ?? setupError,
    failure: state.failure,
    jobs: jobSnapshot.jobs,
    outputName: files.outputName,
    progress: state.progress,
    qa: state.qa,
    renderEngine: state.renderEngine,
    resetFeedback: () => {
      setSetupError(null);
      setViewedJobId(null);
    },
    run,
    selectedJobId: viewedJobId,
    toggleAutoQa,
    viewJob: setViewedJobId,
  };
}
