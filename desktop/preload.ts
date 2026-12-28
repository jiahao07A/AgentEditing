import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import {
  importLocalMediaFromFile,
  type LocalMediaPreloadDependencies,
} from './local-media-bridge.ts';
import {
  PROJECT_STORE_CHANNEL,
  type ProjectStoreRequest,
  type ProjectStoreResponse,
} from '../shared/project-store-transport.ts';
import {
  EDITOR_CREDENTIALS_CHANNEL,
  type EditorBootstrapInfo,
} from '../shared/editor-auth-transport.ts';
import {
  DESKTOP_UPDATE_CHANNELS,
  isDesktopUpdateState,
  type DesktopUpdateCheckSource,
  type DesktopUpdateState,
} from '../shared/desktop-update.ts';
import {
  DESKTOP_INFERENCE_CHANNELS,
  isDesktopAsrResponse,
  isDesktopClapResponse,
  isDesktopInferenceCapabilities,
  isDesktopInferenceProgress,
  isDesktopModelLoadResponse,
  isDesktopSemanticResponse,
  isDesktopRhythmResponse,
  type DesktopAsrPreloadRequest,
  type DesktopAsrRequest,
  type DesktopAsrResponse,
  type DesktopClapRequest,
  type DesktopClapResponse,
  type DesktopInferenceCapabilities,
  type DesktopInferenceProgress,
  type DesktopModelLoadResponse,
  type DesktopSemanticRequest,
  type DesktopSemanticResponse,
  type DesktopRhythmRequest,
  type DesktopRhythmResponse,
} from '../shared/desktop-inference.ts';
import {
  AGENT_PATH_IMPORT_CHANNEL,
  DIRECTORY_IMPORT_CHANNELS,
  isDirectoryImportEvent,
  isDirectoryWatchProgressEvent,
  isDirectoryWatchStartResult,
  type DirectoryImportDisposition,
  type DirectoryImportEvent,
  type AgentPathImportRequest,
  type AgentPathImportResult,
  type DirectoryWatchStartResult,
  type DirectoryWatchSelection,
  type DirectoryWatchProgressEvent,
} from '../shared/directory-import.ts';
import { isTranscriptWindowPayload, TRANSCRIPT_WINDOW_CHANNELS, type TranscriptWindowPayload } from '../shared/transcript-window.ts';
import { AGENT_LOCAL_MEDIA_CHANNEL, type AgentLocalMediaRequest, type AgentLocalMediaResult } from '../shared/agent-local-media.ts';
import { AGENT_LOCAL_TEXT_CHANNEL, type AgentLocalTextRequest, type AgentLocalTextResult } from '../shared/agent-local-text.ts';

export interface DesktopExportDirectoryGrant {
  readonly grantId: string;
  readonly label: string;
}

export interface DesktopExportFileGrant extends DesktopExportDirectoryGrant {
  readonly filename: string;
  readonly directoryId: string;
}

export interface DesktopUpdateApi {
  getState(): Promise<DesktopUpdateState>;
  check(source: DesktopUpdateCheckSource): Promise<DesktopUpdateState>;
  download(): Promise<DesktopUpdateState>;
  install(): Promise<DesktopUpdateState>;
  subscribe(listener: (state: DesktopUpdateState) => void): () => void;
}
export interface DesktopInferenceApi {
  getCapabilities(): Promise<DesktopInferenceCapabilities>;
  setEnabled(enabled: boolean): Promise<void>;
  preloadAsr(request: DesktopAsrPreloadRequest): Promise<DesktopModelLoadResponse>;
  transcribe(request: DesktopAsrRequest): Promise<DesktopAsrResponse>;
  semantic(request: DesktopSemanticRequest): Promise<DesktopSemanticResponse>;
  clap(request: DesktopClapRequest): Promise<DesktopClapResponse>;
  rhythm(request: DesktopRhythmRequest): Promise<DesktopRhythmResponse>;
  cancel(requestId: string): Promise<void>;
  subscribeProgress(listener: (progress: DesktopInferenceProgress) => void): () => void;
}


export interface OpenChatCutDesktopApi {
  resolveHandoff: import('../shared/resolve-handoff.ts').ResolveDesktopApi;
  getPathForFile(file: File): string | undefined;
  platform: NodeJS.Platform;
  detectCodex(): Promise<boolean>;
  chooseCodexWorkspace(): Promise<string | null>;
  openCodex(request: import('../shared/codex-handoff').CodexHandoff, workspace?: string): Promise<boolean>;
  selectDirectory(defaultPath?: string): Promise<string | null>;
  selectExportDirectory(): Promise<DesktopExportDirectoryGrant | null>;
  selectExportFile(suggestedFilename: string): Promise<DesktopExportFileGrant | null>;
  restoreExportDirectory(): Promise<DesktopExportDirectoryGrant | null>;
  importLocalMedia(file: File): Promise<{ src: string; storedName: string; contentHash: string } | null>;
  prepareTransparentMovProxy(storedName: string): Promise<{ src: string } | null>;
  supportsIncrementalWatch: true;
  startImportDirectoryWatch(
    projectId: string,
    existingContentHashes: readonly string[],
    selection?: DirectoryWatchSelection,
  ): Promise<DirectoryWatchStartResult | null>;
  activateImportDirectoryWatch(watchId: string): Promise<void>;
  acknowledgeImportDirectoryFile(
    watchId: string,
    importId: string,
    disposition: DirectoryImportDisposition,
  ): Promise<void>;
  stopImportDirectoryWatch(watchId: string): Promise<void>;
  cancelImportDirectoryWatchStart(projectId: string, requestId?: string): Promise<void>;
  subscribeImportDirectoryProgress(listener: (event: DirectoryWatchProgressEvent) => void): () => void;
  importAgentPaths(request: AgentPathImportRequest): Promise<AgentPathImportResult>;
  browseLocalMedia(request: AgentLocalMediaRequest): Promise<AgentLocalMediaResult>;
  readLocalTextFile(request: AgentLocalTextRequest): Promise<AgentLocalTextResult>;
  subscribeImportDirectory(listener: (event: DirectoryImportEvent) => void): () => void;
  windowAction(action: 'close' | 'minimize' | 'toggle-maximize' | 'apply-ui-scale' | 'restart-storage'): Promise<void>;
  zoomStep(step: number | 'reset'): Promise<void>;
  subscribeUiScale(listener: (scale: number) => void): () => void;
  openTranscriptWindow(payload: TranscriptWindowPayload): Promise<void>;
  subscribeTranscriptWindow(listener: (payload: TranscriptWindowPayload) => void): () => void;
  requestTranscriptWindowPayload(): Promise<TranscriptWindowPayload | null>;
  revealExport(destinationId: string, filename: string): Promise<void>;
  projectStore(request: ProjectStoreRequest): Promise<ProjectStoreResponse>;
  editorCredentials(): Promise<EditorBootstrapInfo>;
  updates: DesktopUpdateApi;
  inference: DesktopInferenceApi;
}

const localMediaPreloadDependencies: LocalMediaPreloadDependencies<File> = {
  getPathForFile: webUtils.getPathForFile.bind(webUtils),
  invoke: ipcRenderer.invoke.bind(ipcRenderer),
};

async function invokeDesktopUpdate(
  channel: string,
  ...args: unknown[]
): Promise<DesktopUpdateState> {
  const state: unknown = await ipcRenderer.invoke(channel, ...args);
  if (!isDesktopUpdateState(state)) throw new Error('invalid desktop update state');
  return state;
}

async function invokeResolveJob<T>(channel: string, id: string,
  listener: (update: import('../shared/resolve-handoff.ts').HandoffProgress) => void, ...args: unknown[]): Promise<T> {
  const progress = (_event: IpcRendererEvent, job: string, update: import('../shared/resolve-handoff.ts').HandoffProgress) => {
    if (job === id) listener(update);
  };
  ipcRenderer.on('ae:resolve-progress', progress);
  try {
    return await ipcRenderer.invoke(channel, id, ...args);
  } finally {
    ipcRenderer.removeListener('ae:resolve-progress', progress);
  }
}

const api: OpenChatCutDesktopApi = {
  resolveHandoff: {
    deliver: (id, listener) => invokeResolveJob('ae:resolve-deliver', id, listener),
    importPackage: (id, listener) => invokeResolveJob('ae:resolve-import', id, listener),
    check: (request, id) => ipcRenderer.invoke('ae:resolve-check', request, id),
    cancel: id => ipcRenderer.invoke('ae:resolve-cancel', id),
    run: (id, request, listener) => invokeResolveJob('ae:resolve-handoff', id, listener, request),
  },
  getPathForFile: (file) => webUtils.getPathForFile(file) || undefined,
  platform: process.platform,
  detectCodex: () => ipcRenderer.invoke('openchatcut:codex', 'detect'),
  chooseCodexWorkspace: () => ipcRenderer.invoke('openchatcut:codex', 'choose'),
  openCodex: (request, workspace) => ipcRenderer.invoke('openchatcut:codex', 'open', request, workspace),
  selectDirectory: (defaultPath) =>
    ipcRenderer.invoke('openchatcut:select-directory', defaultPath) as Promise<string | null>,
  selectExportDirectory: () =>
    ipcRenderer.invoke('openchatcut:select-export-directory') as Promise<DesktopExportDirectoryGrant | null>,
  selectExportFile: (suggestedFilename) =>
    ipcRenderer.invoke('openchatcut:select-export-file', suggestedFilename) as Promise<DesktopExportFileGrant | null>,
  restoreExportDirectory: () =>
    ipcRenderer.invoke('openchatcut:restore-export-directory') as Promise<DesktopExportDirectoryGrant | null>,
  importLocalMedia: (file) => importLocalMediaFromFile(file, localMediaPreloadDependencies),
  prepareTransparentMovProxy: (storedName) =>
    ipcRenderer.invoke('openchatcut:transparent-mov-proxy', storedName) as Promise<{ src: string } | null>,
  supportsIncrementalWatch: true,
  startImportDirectoryWatch: async (projectId, existingContentHashes, selection) => {
    const anchor = selection?.anchor ? webUtils.getPathForFile(selection.anchor) : undefined;
    if (selection?.anchor && !anchor) throw new Error('无法获取监听目录');
    const value: unknown = await ipcRenderer.invoke(
      DIRECTORY_IMPORT_CHANNELS.start, projectId, existingContentHashes, selection?.policy, anchor, selection?.depth,
    );
    if (value === null) return null;
    if (!isDirectoryWatchStartResult(value)) throw new Error('invalid directory watch response');
    return value;
  },
  activateImportDirectoryWatch: (watchId) =>
    ipcRenderer.invoke(DIRECTORY_IMPORT_CHANNELS.activate, watchId) as Promise<void>,
  importAgentPaths: (request) =>
    ipcRenderer.invoke(AGENT_PATH_IMPORT_CHANNEL, request) as Promise<AgentPathImportResult>,
  browseLocalMedia: (request) =>
    ipcRenderer.invoke(AGENT_LOCAL_MEDIA_CHANNEL, request) as Promise<AgentLocalMediaResult>,
  readLocalTextFile: (request) =>
    ipcRenderer.invoke(AGENT_LOCAL_TEXT_CHANNEL, request) as Promise<AgentLocalTextResult>,
  acknowledgeImportDirectoryFile: (watchId, importId, disposition) =>
    ipcRenderer.invoke(
      DIRECTORY_IMPORT_CHANNELS.acknowledge, watchId, importId, disposition,
    ) as Promise<void>,
  stopImportDirectoryWatch: (watchId) =>
    ipcRenderer.invoke(DIRECTORY_IMPORT_CHANNELS.stop, watchId) as Promise<void>,
  cancelImportDirectoryWatchStart: (projectId, requestId) =>
    ipcRenderer.invoke(DIRECTORY_IMPORT_CHANNELS.cancelStart, projectId, ...requestId ? [requestId] : []) as Promise<void>,
  subscribeImportDirectoryProgress: (listener) => {
    const handleProgress = (_event: IpcRendererEvent, value: unknown): void => {
      if (isDirectoryWatchProgressEvent(value)) listener(value);
    };
    ipcRenderer.on(DIRECTORY_IMPORT_CHANNELS.progress, handleProgress);
    return () => { ipcRenderer.removeListener(DIRECTORY_IMPORT_CHANNELS.progress, handleProgress); };
  },
  subscribeImportDirectory: (listener) => {
    const handleImported = (_event: IpcRendererEvent, value: unknown): void => {
      if (isDirectoryImportEvent(value)) listener(value);
    };
    ipcRenderer.on(DIRECTORY_IMPORT_CHANNELS.imported, handleImported);
    return () => { ipcRenderer.removeListener(DIRECTORY_IMPORT_CHANNELS.imported, handleImported); };
  },
  windowAction: (action) =>
    ipcRenderer.invoke('openchatcut:window-action', action) as Promise<void>,
  zoomStep: (step) =>
    ipcRenderer.invoke('openchatcut:zoom-step', step) as Promise<void>,
  subscribeUiScale: (listener) => {
    const handleScale = (_event: IpcRendererEvent, value: unknown): void => {
      if (typeof value === 'number' && Number.isFinite(value)) listener(value);
    };
    ipcRenderer.on('openchatcut:ui-scale-changed', handleScale);
    return () => { ipcRenderer.removeListener('openchatcut:ui-scale-changed', handleScale); };
  },
  openTranscriptWindow: (payload) =>
    ipcRenderer.invoke(TRANSCRIPT_WINDOW_CHANNELS.open, payload) as Promise<void>,
  subscribeTranscriptWindow: (listener) => {
    const handleUpdate = (_event: IpcRendererEvent, value: unknown): void => {
      if (isTranscriptWindowPayload(value)) listener(value);
    };
    ipcRenderer.on(TRANSCRIPT_WINDOW_CHANNELS.update, handleUpdate);
    return () => { ipcRenderer.removeListener(TRANSCRIPT_WINDOW_CHANNELS.update, handleUpdate); };
  },
  requestTranscriptWindowPayload: async () => {
    const value: unknown = await ipcRenderer.invoke(TRANSCRIPT_WINDOW_CHANNELS.request);
    return isTranscriptWindowPayload(value) ? value : null;
  },
  revealExport: (destinationId, filename) =>
    ipcRenderer.invoke('openchatcut:reveal-export', destinationId, filename) as Promise<void>,
  projectStore: (request) =>
    ipcRenderer.invoke(PROJECT_STORE_CHANNEL, request) as Promise<ProjectStoreResponse>,
  editorCredentials: () =>
    ipcRenderer.invoke(EDITOR_CREDENTIALS_CHANNEL) as Promise<EditorBootstrapInfo>,
  inference: {
    setEnabled: (enabled) =>
      ipcRenderer.invoke(DESKTOP_INFERENCE_CHANNELS.setEnabled, enabled) as Promise<void>,
    getCapabilities: async () => {
      const value: unknown = await ipcRenderer.invoke(DESKTOP_INFERENCE_CHANNELS.capabilities);
      if (!isDesktopInferenceCapabilities(value)) throw new Error('invalid desktop inference capabilities');
      return value;
    },
    preloadAsr: async (request) => {
      const value: unknown = await ipcRenderer.invoke(DESKTOP_INFERENCE_CHANNELS.preloadAsr, request);
      if (!isDesktopModelLoadResponse(value)) throw new Error('invalid desktop ASR preload response');
      return value;
    },
    transcribe: async (request) => {
      const value: unknown = await ipcRenderer.invoke(DESKTOP_INFERENCE_CHANNELS.transcribe, request);
      if (!isDesktopAsrResponse(value)) throw new Error('invalid desktop ASR response');
      return value;
    },
    semantic: async (request) => {
      const value: unknown = await ipcRenderer.invoke(DESKTOP_INFERENCE_CHANNELS.semantic, request);
      if (!isDesktopSemanticResponse(value)) throw new Error('invalid desktop semantic response');
      return value;
    },
    clap: async (request) => {
      const value: unknown = await ipcRenderer.invoke(DESKTOP_INFERENCE_CHANNELS.clap, request);
      if (!isDesktopClapResponse(value)) throw new Error('invalid desktop CLAP response');
      return value;
    },
    rhythm: async (request) => {
      const value: unknown = await ipcRenderer.invoke(DESKTOP_INFERENCE_CHANNELS.rhythm, request);
      if (!isDesktopRhythmResponse(value)) throw new Error('invalid desktop rhythm response');
      return value;
    },
    cancel: (requestId) =>
      ipcRenderer.invoke(DESKTOP_INFERENCE_CHANNELS.cancel, requestId) as Promise<void>,
    subscribeProgress: (listener) => {
      const handleProgress = (_event: IpcRendererEvent, value: unknown): void => {
        if (isDesktopInferenceProgress(value)) listener(value);
      };
      ipcRenderer.on(DESKTOP_INFERENCE_CHANNELS.progress, handleProgress);
      return () => { ipcRenderer.removeListener(DESKTOP_INFERENCE_CHANNELS.progress, handleProgress); };
    },
  },
  updates: {
    getState: () => invokeDesktopUpdate(DESKTOP_UPDATE_CHANNELS.getState),
    check: (source) => invokeDesktopUpdate(DESKTOP_UPDATE_CHANNELS.check, source),
    download: () => invokeDesktopUpdate(DESKTOP_UPDATE_CHANNELS.download),
    install: () => invokeDesktopUpdate(DESKTOP_UPDATE_CHANNELS.install),
    subscribe: (listener) => {
      const handleState = (_event: IpcRendererEvent, state: unknown): void => {
        if (isDesktopUpdateState(state)) listener(state);
      };
      ipcRenderer.on(DESKTOP_UPDATE_CHANNELS.state, handleState);
      return () => { ipcRenderer.removeListener(DESKTOP_UPDATE_CHANNELS.state, handleState); };
    },
  },
};

contextBridge.exposeInMainWorld('openChatCutDesktop', api);
