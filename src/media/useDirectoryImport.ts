import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DirectoryImportedFile,
  DirectoryImportDisposition,
  DirectoryImportEvent,
  DirectoryWatchStartResult,
  DirectoryWatchSelection,
  DirectoryWatchProgressEvent,
} from '../../shared/directory-import';
import { normalizeSha256Hash } from '../../shared/content-hash';
import type { MediaAsset, MediaFolder } from '../editor/types';
import type { t as translate } from '../i18n/locale';
import { currentContentHashes, identifyWatchFile, waitForManualImport } from './watchIdentity';
import { directoryFileToAsset } from './directoryImportAsset';
import { mediaCompatibilityErrorMessage } from './mediaImportConflict';

export interface DirectoryImportDesktopApi {
  startImportDirectoryWatch(
    projectId: string,
    existingContentHashes: readonly string[],
    selection?: DirectoryWatchSelection,
  ): Promise<DirectoryWatchStartResult | null>;
  cancelImportDirectoryWatchStart?(projectId: string, requestId?: string): Promise<void>;
  subscribeImportDirectoryProgress?(listener: (event: DirectoryWatchProgressEvent) => void): () => void;
  activateImportDirectoryWatch(watchId: string): Promise<void>;
  acknowledgeImportDirectoryFile(
    watchId: string,
    importId: string,
    disposition: DirectoryImportDisposition,
  ): Promise<void>;
  stopImportDirectoryWatch(watchId: string): Promise<void>;
  subscribeImportDirectory(listener: (event: DirectoryImportEvent) => void): () => void;
}

export interface ActiveDirectoryWatch {
  readonly watchId: string;
  readonly directoryName: string;
  readonly summary?: string;
}

export interface WatchPlacement {
  summary: string;
  parent?: string;
  key: (file: DirectoryImportedFile) => string | undefined;
  target: (directory: string, file: DirectoryImportedFile, exists?: (id: string) => boolean) => string | undefined;
}

interface RuntimeSession extends ActiveDirectoryWatch {
  readonly projectId: string;
  readonly placement?: WatchPlacement;
  readonly acceptedHashes: Set<string>;
  cancelled: boolean;
  queue: Promise<void>;
  waiting: Set<Promise<void>>;
}

export interface DirectoryImportRuntimeOptions {
  api: DirectoryImportDesktopApi;
  getProjectId: () => string;
  getFps: () => number;
  getAssets: () => readonly MediaAsset[];
  hasFolder?: (id: string) => boolean;
  /** `durationFps`: the rate the asset's duration was counted at, which the project may have left since. */
  ingest: (asset: MediaAsset, durationFps: number) => void;
  convert?: typeof directoryFileToAsset;
  onWatchChange: (watch: ActiveDirectoryWatch | null) => void;
  onBusyChange: (busy: boolean) => void;
  onProgressChange?: (progress: DirectoryWatchProgressEvent | null) => void;
  onError: (reason: unknown) => void;
}

function publicationKey(watchId: string, importId: string): string {
  return `${watchId}\0${importId}`;
}

export class DirectoryImportRuntime {
  readonly #options: DirectoryImportRuntimeOptions;
  #session: RuntimeSession | null = null;
  readonly #pendingAccepted = new Map<string, { watchId: string; file: DirectoryImportedFile }>();
  #startVersion = 0;
  #pendingProjectId: string | null = null;
  #requestId?: string;
  #failed = false;

  constructor(options: DirectoryImportRuntimeOptions) {
    this.#options = options;
  }

  get activeWatch(): ActiveDirectoryWatch | null {
    const session = this.#session;
    return session ? {
      watchId: session.watchId, directoryName: session.directoryName,
      ...(session.placement ? { summary: session.placement.summary } : {}),
    } : null;
  }

  async start(selection?: DirectoryWatchSelection, placement?: WatchPlacement): Promise<ActiveDirectoryWatch | null> {
    if (selection) {
      if (this.#session || this.#pendingProjectId) return null;
    } else {
      await this.stop();
    }
    const version = ++this.#startVersion;
    const projectId = this.#options.getProjectId();
    this.#pendingProjectId = projectId;
    this.#requestId = selection?.policy.requestId;
    this.#failed = false;
    this.#options.onBusyChange(true);
    try {
      const hashes = currentContentHashes(this.#options.getAssets());
      const result = await this.#options.api.startImportDirectoryWatch(projectId, hashes, selection);
      if (!result) return null;
      if (version !== this.#startVersion || result.projectId !== projectId
        || this.#options.getProjectId() !== projectId) {
        await this.#options.api.stopImportDirectoryWatch(result.watchId);
        if (result.projectId !== projectId) this.#options.onError(new Error('directory watch project mismatch'));
        return null;
      }
      const session = this.#createSession(result, hashes, placement);
      for (const file of result.files) this.#enqueue(session, file);
      await session.queue;
      if (this.#isCurrent(session)) await this.#options.api.activateImportDirectoryWatch(session.watchId);
      return this.#isCurrent(session) ? this.activeWatch : null;
    } catch (reason) {
      if (version !== this.#startVersion) return null;
      this.#pendingProjectId = null;
      this.#options.onError(reason);
      await this.stop();
      if (selection) throw reason;
      return null;
    } finally {
      if (version === this.#startVersion) {
        this.#pendingProjectId = null;
        if (!this.#failed) this.#options.onProgressChange?.(null);
        this.#options.onBusyChange(false);
      }
    }
  }

  handleProgress(event: DirectoryWatchProgressEvent): void {
    if (event.projectId !== this.#options.getProjectId()) return;
    if (this.#session ? event.watchId !== this.#session.watchId : event.projectId !== this.#pendingProjectId) return;
    if (event.phase === 'stopped') {
      this.#startVersion += 1;
      this.#pendingProjectId = null;
      if (this.#session) this.#session.cancelled = true;
      this.#session = null;
      this.#options.onProgressChange?.(null);
      this.#options.onWatchChange(null);
      this.#options.onBusyChange(false);
      return;
    }
    this.#failed = event.failedFiles > 0;
    this.#options.onProgressChange?.(event.phase === 'ready' && !this.#failed ? null : event);
    if (event.phase === 'error') {
      this.#options.onError(new Error(event.error ?? 'Directory watch stopped; import was incomplete'));
      void this.stop();
    }
  }

  handleEvent(event: DirectoryImportEvent): void {
    const session = this.#session;
    if (!session || event.watchId !== session.watchId) return;
    if (event.projectId !== session.projectId) {
      this.#enqueueRejection(session, event.file);
      return;
    }
    this.#enqueue(session, event.file);
  }

  async settle(): Promise<void> {
    const session = this.#session;
    if (!session) return;
    await session.queue;
    while (session.waiting.size) {
      await Promise.all(session.waiting);
      await session.queue;
    }
  }

  async stop(): Promise<void> {
    this.#startVersion += 1;
    const pendingProjectId = this.#pendingProjectId;
    const requestId = this.#requestId;
    this.#requestId = undefined;
    this.#pendingProjectId = null;
    this.#options.onProgressChange?.(null);
    const session = this.#session;
    this.#session = null;
    this.#options.onWatchChange(null);
    this.#options.onBusyChange(false);
    if (pendingProjectId) {
      try { await this.#options.api.cancelImportDirectoryWatchStart?.(pendingProjectId, requestId); }
      catch (reason) { this.#options.onError(reason); }
    }
    if (!session) {
      await this.#reconcileAccepted();
      return;
    }
    session.cancelled = true;
    await session.queue;
    await Promise.all(session.waiting);
    try {
      await this.#options.api.stopImportDirectoryWatch(session.watchId);
    } catch (reason) {
      this.#options.onError(reason);
    }
    await this.#reconcileAccepted(session.watchId);
  }

  #createSession(result: DirectoryWatchStartResult, hashes: readonly string[], placement?: WatchPlacement): RuntimeSession {
    this.#pendingProjectId = null;
    const session: RuntimeSession = {
      watchId: result.watchId,
      projectId: result.projectId,
      directoryName: result.directoryName,
      placement, acceptedHashes: new Set(hashes),
      cancelled: false,
      queue: Promise.resolve(), waiting: new Set(),
    };
    this.#session = session;
    this.#options.onWatchChange(this.activeWatch);
    return session;
  }

  #enqueue(session: RuntimeSession, file: DirectoryImportedFile): void {
    session.queue = session.queue
      .then(() => this.#processFile(session, file))
      .catch((reason: unknown) => this.#options.onError(reason));
  }

  #enqueueRejection(session: RuntimeSession, file: DirectoryImportedFile): void {
    session.queue = session.queue
      .then(() => this.#acknowledge(session, file, 'rejected'))
      .catch((reason: unknown) => this.#options.onError(reason));
  }

  async #processFile(session: RuntimeSession, file: DirectoryImportedFile, progress: {
    fps: number; asset?: MediaAsset; reserved?: boolean; deadline?: number;
  } = { fps: this.#options.getFps() }): Promise<void> {
    const { fps } = progress;
    let hash: string | undefined;
    try {
      const source = session.placement?.key(file);
      // Revalidate after conversion, after IPC and on each resume. Keep the
      // existing reservation while waiting outside the serial ingestion queue.
      while (true) {
        if (!this.#isCurrent(session)) {
          await this.#acknowledge(session, file, 'rejected');
          return;
        }
        hash = normalizeSha256Hash(progress.asset?.sourceContentHash) ?? normalizeSha256Hash(file.contentHash);
        const identity = () => identifyWatchFile(this.#options.getAssets(), session.acceptedHashes, hash, source);
        const status = identity();
        if (status === 'duplicate') {
          await this.#acknowledge(session, file, 'duplicate');
          return;
        }
        if (status === 'pending') {
          const deadline = progress.deadline ??= Date.now() + 30000;
          const task = waitForManualImport(() => this.#isCurrent(session), identity, deadline)
            .then(ready => {
              if (!ready) return this.#acknowledge(session, file, 'rejected');
              session.queue = session.queue.then(() => this.#processFile(session, file, progress))
                .catch(reason => this.#options.onError(reason));
            })
            .catch(reason => this.#options.onError(reason)).finally(() => session.waiting.delete(task));
          session.waiting.add(task);
          return;
        }
        if (!progress.asset) {
          const converted = await (this.#options.convert ?? directoryFileToAsset)(file, fps);
          progress.asset = source ? { ...converted, copySourceKey: source } : converted;
          continue;
        }
        if (progress.reserved) break;
        await this.#acknowledge(session, file, 'reserved');
        progress.reserved = true;
      }
      let asset = progress.asset;
      if (session.placement) {
        const { parent, target } = session.placement;
        const exists = this.#options.hasFolder;
        if (parent && exists && !exists(parent)) {
          void this.stop();
          throw new Error('监听目标文件夹已删除，已停止监听。请重新选择导入位置。');
        }
        const folderId = target(session.directoryName, file, exists);
        if (folderId) asset = { ...asset, folderId };
      }
      this.#options.ingest(asset, fps);
    } catch (reason) {
      try {
        await this.#acknowledge(session, file, 'rejected');
      } catch (error) {
        this.#options.onError(error);
      }
      this.#options.onError(reason);
      return;
    }
    if (hash) session.acceptedHashes.add(hash);

    const pendingKey = publicationKey(session.watchId, file.importId);
    this.#pendingAccepted.set(pendingKey, { watchId: session.watchId, file });
    try {
      await this.#acknowledge(session, file, 'accepted');
      this.#pendingAccepted.delete(pendingKey);
    } catch (reason) {
      try {
        await this.#acknowledge(session, file, 'accepted');
        this.#pendingAccepted.delete(pendingKey);
      } catch (retryReason) {
        this.#options.onError(reason);
        this.#options.onError(retryReason);
      }
    }
  }

  async #reconcileAccepted(watchId?: string): Promise<void> {
    for (const [pendingKey, pending] of [...this.#pendingAccepted]) {
      if (watchId && pending.watchId !== watchId) continue;
      try {
        await this.#options.api.acknowledgeImportDirectoryFile(
          pending.watchId,
          pending.file.importId,
          'accepted',
        );
        this.#pendingAccepted.delete(pendingKey);
      } catch (reason) {
        this.#options.onError(reason);
      }
    }
  }

  async #acknowledge(
    session: RuntimeSession,
    file: DirectoryImportedFile,
    disposition: DirectoryImportDisposition,
  ): Promise<void> {
    await this.#options.api.acknowledgeImportDirectoryFile(
      session.watchId,
      file.importId,
      disposition,
    );
  }

  async retry(): Promise<void> {
    const session = this.#session;
    if (!session || !this.#isCurrent(session)) return;
    try { await this.#options.api.activateImportDirectoryWatch(session.watchId); }
    catch (reason) { if (this.#isCurrent(session)) this.#options.onError(reason); }
  }

  #isCurrent(session: RuntimeSession): boolean {
    return this.#session === session && !session.cancelled
      && this.#options.getProjectId() === session.projectId;
  }
}

export function bindDirectoryImportRuntime(
  api: DirectoryImportDesktopApi,
  runtime: DirectoryImportRuntime,
): () => Promise<void> {
  const unsubscribe = api.subscribeImportDirectory((event) => runtime.handleEvent(event));
  const unsubscribeProgress = api.subscribeImportDirectoryProgress?.((event) => runtime.handleProgress(event));
  return async () => {
    unsubscribe();
    unsubscribeProgress?.();
    await runtime.stop();
  };
}

interface UseDirectoryImportOptions {
  projectId: string;
  fps: number;
  assets: readonly MediaAsset[];
  folders: readonly MediaFolder[];
  ingest: (asset: MediaAsset, durationFps: number) => void;
  onError: (message: string | null) => void;
  t: typeof translate;
}

export interface UseDirectoryImportState {
  available: boolean;
  busy: boolean;
  activeWatch: ActiveDirectoryWatch | null;
  progress?: DirectoryWatchProgressEvent | null;
  start: () => Promise<void>;
  retry: () => Promise<void>;
  startSelected?: (selection: DirectoryWatchSelection, placement: WatchPlacement, signal: AbortSignal) => Promise<boolean>;
  stop: () => Promise<void>;
}

function directoryApiOf(value: Window['openChatCutDesktop']): DirectoryImportDesktopApi | null {
  if (!value || typeof value.startImportDirectoryWatch !== 'function'
    || typeof value.activateImportDirectoryWatch !== 'function'
    || typeof value.acknowledgeImportDirectoryFile !== 'function'
    || typeof value.stopImportDirectoryWatch !== 'function'
    || typeof value.subscribeImportDirectory !== 'function') return null;
  return value;
}

export function useDirectoryImport(options: UseDirectoryImportOptions): UseDirectoryImportState {
  const optionsRef = useRef(options); optionsRef.current = options;
  const api = directoryApiOf(window.openChatCutDesktop);
  const runtimeRef = useRef<DirectoryImportRuntime | null>(null);
  const [progress, setProgress] = useState<DirectoryWatchProgressEvent | null>(null);
  const [busy, setBusy] = useState(false); const [activeWatch, setActiveWatch] = useState<ActiveDirectoryWatch | null>(null);

  useEffect(() => {
    setBusy(false); setActiveWatch(null);
    if (!api) {
      runtimeRef.current = null;
      return;
    }
    let live = true;
    const runtime = new DirectoryImportRuntime({
      api,
      getProjectId: () => optionsRef.current.projectId,
      getFps: () => optionsRef.current.fps,
      getAssets: () => optionsRef.current.assets,
      hasFolder: id => optionsRef.current.folders.some(folder => folder.id === id),
      ingest: (asset, durationFps) => optionsRef.current.ingest(asset, durationFps),
      onWatchChange: (watch) => { if (live) setActiveWatch(watch); },
      onProgressChange: (next) => { if (live) setProgress(next); },
      onBusyChange: (next) => { if (live) setBusy(next); },
      onError: (reason) => {
        if (!live) return;
        optionsRef.current.onError(optionsRef.current.t('监听文件夹导入失败：{error}', {
          error: mediaCompatibilityErrorMessage(reason, optionsRef.current.t)
            ?? (reason instanceof Error ? reason.message : String(reason)),
        }));
      },
    });
    runtimeRef.current = runtime;
    const release = bindDirectoryImportRuntime(api, runtime);
    return () => {
      live = false;
      if (runtimeRef.current === runtime) runtimeRef.current = null;
      void release();
    };
  }, [api]);

  useEffect(() => {
    optionsRef.current.onError(null); void runtimeRef.current?.stop();
  }, [options.projectId]);

  const start = useCallback(async () => {
    optionsRef.current.onError(null);
    await runtimeRef.current?.start();
  }, []);
  const stop = useCallback(async () => {
    await runtimeRef.current?.stop();
  }, []);
  const startSelected = useCallback(async (
    selection: DirectoryWatchSelection, placement: WatchPlacement, signal: AbortSignal,
  ) => {
    const runtime = runtimeRef.current;
    if (!runtime || signal.aborted || runtime.activeWatch || optionsRef.current.projectId !== options.projectId) return false;
    optionsRef.current.onError(null);
    const cancel = () => { void runtime.stop(); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      return !!await runtime.start(selection, placement);
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }, [options.projectId]);
  return { available: api !== null, busy, activeWatch, progress, start, stop,
    retry: async () => { optionsRef.current.onError(null); await runtimeRef.current?.retry(); },
    startSelected: api && window.openChatCutDesktop?.supportsIncrementalWatch ? startSelected : undefined };
}
