import { WatchInventory } from './directory-watch-inventory.ts';
import { randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { lstat, opendir, readdir, realpath } from 'node:fs/promises';
import { basename, relative, sep } from 'node:path';
import type { DirectoryWatchPolicy, DirectoryImportDisposition, DirectoryImportedFile, DirectoryImportEvent, DirectoryWatchStartResult, DirectoryWatchProgressEvent } from '../shared/directory-import.ts';
import {
  canonicalCurrentUploadDirectory,
  DirectoryDestinationChangedError,
  DirectoryImportCancelledError,
  importDirectoryCandidate,
  removeDirectoryImportFiles,
  type DirectoryCandidateRequest,
  type DirectoryCandidateResult,
  type PreparedDirectoryImport,
} from './directory-watch-import.ts';
import { createDirectoryWatchHandle, type DirectoryEntry, type DirectoryWatchHandle } from './directory-watch-handle.ts';
export { createDirectoryWatchHandle, DirectoryScanLimitError } from './directory-watch-handle.ts';
export type { DirectoryEntry, DirectoryWatchHandle } from './directory-watch-handle.ts';
export { DIRECTORY_SCAN_MAX_FILES, DIRECTORY_SCAN_MAX_DEPTH, DIRECTORY_SCAN_MAX_ENTRIES } from '../shared/directory-scan.ts';
import { scanImportDirectory, type ScanCandidate } from './directory-scan.ts';
export { scanImportDirectory } from './directory-scan.ts';

type WatchPhase = 'created' | 'starting' | 'inactive' | 'active' | 'stopping' | 'stopped';

export interface DirectoryWatchDependencies {
  readonly readIdentity?: (path: string) => Promise<string>;
  readonly readdir: (path: string) => Promise<readonly DirectoryEntry[]>;
  readonly iterateEntries?: (path: string) => AsyncIterable<DirectoryEntry>;
  readonly watch: (path: string, listener: () => void) => DirectoryWatchHandle;
  readonly realpath: (path: string) => Promise<string>;
  readonly canonicalUploadDirectory: () => Promise<string>;
  readonly settleWrites: () => Promise<void>;
  readonly importCandidate: (request: DirectoryCandidateRequest) => Promise<DirectoryCandidateResult>;
  readonly removeFiles: (paths: readonly string[]) => Promise<void>;
  readonly randomId: () => string;
}

export interface DirectoryWatchSessionOptions {
  readonly watchId: string;
  readonly projectId: string;
  readonly root: string;
  readonly pinnedUploadDirectory: string;
  readonly policy?: DirectoryWatchPolicy;
  readonly existingContentHashes: readonly string[];
  readonly onImported: (event: DirectoryImportEvent) => boolean;
  readonly onFatalError?: (error: unknown) => void;
  readonly onProgress?: (progress: DirectoryWatchProgressEvent) => void;
  readonly onFileError?: (error: unknown) => void;
}

interface Publication {
  readonly paths: readonly string[];
  readonly state: 'uncommitted' | 'reserved' | 'committed' | 'rejected';
}

const DEFAULT_DEPENDENCIES: DirectoryWatchDependencies = {
  readIdentity: async path => {
    const info = await lstat(path, { bigint: true });
    return [info.dev, info.ino, info.birthtimeNs].join('/');
  },
  readdir: (path) => readdir(path, { withFileTypes: true }) as Promise<Dirent[]>,
  iterateEntries: async function* (path) {
    const directory = await opendir(path);
    for await (const entry of directory) yield entry;
  },
  watch: (path, listener) => createDirectoryWatchHandle(path, listener),
  realpath,
  canonicalUploadDirectory: canonicalCurrentUploadDirectory,
  settleWrites: () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 250);
    return promise;
  },
  importCandidate: (request) => importDirectoryCandidate(request),
  removeFiles: (paths) => removeDirectoryImportFiles(paths),
  randomId: randomUUID,
};

export class DirectoryWatchSession {
  readonly watchId: string;
  readonly projectId: string;
  readonly directoryName: string;

  private readonly options: DirectoryWatchSessionOptions;
  private readonly dependencies: DirectoryWatchDependencies;
  private readonly inventory: WatchInventory;
  private readonly publications = new Map<string, Publication>();
  private readonly initialFiles: DirectoryImportedFile[] = [];
  private phase: WatchPhase = 'created';
  private watcher: DirectoryWatchHandle | null = null;
  private runner: Promise<void> | null = null;
  private activeAbortController: AbortController | null = null;
  private generation = 0;
  private reconciledGeneration = -1;
  private dirty = false;
  private closeError: unknown;
  private progress: Omit<DirectoryWatchProgressEvent, 'watchId' | 'projectId'> = {
    phase: 'scanning', scannedEntries: 0, mediaFiles: 0, completedFiles: 0, totalFiles: 0, failedFiles: 0,
  };

  private reportProgress(update: Partial<typeof this.progress>): void {
    this.progress = { ...this.progress, ...update };
    this.options.onProgress?.({ ...this.progress, watchId: this.watchId, projectId: this.projectId });
  }

  constructor(
    options: DirectoryWatchSessionOptions,
    dependencies: DirectoryWatchDependencies = DEFAULT_DEPENDENCIES,
  ) {
    this.options = options;
    this.dependencies = dependencies;
    this.watchId = options.watchId;
    this.projectId = options.projectId;
    this.directoryName = basename(options.root);
    this.inventory = new WatchInventory(options.root, options.existingContentHashes, options.policy);
  }

  async start(): Promise<DirectoryWatchStartResult> {
    if (this.phase !== 'created') throw new Error('directory watch was already started');
    this.phase = 'starting';
    try {
      this.watcher = this.dependencies.watch(this.options.root, () => this.markDirty());
      this.attachWatcherErrorHandler(this.watcher);
      await this.requestScan();
      this.assertReady();
      this.phase = 'inactive';
      return {
        watchId: this.watchId,
        projectId: this.projectId,
        directoryName: this.directoryName,
        files: [...this.initialFiles],
      };
    } catch (error) {
      this.beginStop();
      await this.finishStop();
      throw error;
    }
  }

  async activate(): Promise<void> {
    if (this.phase === 'active') {
      this.inventory.retryNow();
      await this.requestScan();
      this.assertReady();
      return;
    }
    if (this.phase !== 'inactive') throw new Error('directory watch is not ready for activation');
    this.phase = 'active';
    if (!this.options.policy) this.inventory.retryNow();
    try {
      await this.requestScan();
      this.assertReady();
    } catch (error) {
      this.beginStop(error);
      await this.finishStop();
      throw error;
    }
  }

  async acknowledge(importId: string, disposition: DirectoryImportDisposition): Promise<void> {
    const publication = this.publications.get(importId);
    if (!publication) throw new Error('directory import grant is unavailable');
    if (disposition === 'reserved') {
      if (publication.state === 'rejected') throw new Error('directory import grant is unavailable');
      if (publication.state === 'uncommitted') {
        if (this.cancelled()) throw new Error('directory watch is stopped');
        this.publications.set(importId, { ...publication, state: 'reserved' });
      }
      return;
    }
    if (disposition === 'accepted') {
      if (publication.state === 'rejected') throw new Error('directory import grant is unavailable');
      if (publication.state === 'uncommitted') throw new Error('directory import publication is not reserved');
      if (publication.state === 'reserved') {
        this.publications.set(importId, { ...publication, state: 'committed' });
        this.settlePublication(importId, true);
      }
      return;
    }
    if (publication.state === 'rejected') return;
    if (publication.state === 'committed') throw new Error('directory import publication is already committed');
    await this.dependencies.removeFiles(publication.paths);
    if (this.publications.get(importId) === publication) {
      this.publications.set(importId, { ...publication, state: 'rejected' });
      this.settlePublication(importId, disposition === 'duplicate');
    }
  }

  private settlePublication(id: string, accepted: boolean) {
    const previous = this.inventory.status.failedFiles;
    this.inventory.settle(id, accepted);
    if (this.cancelled()) return;
    if (previous !== this.inventory.status.failedFiles) this.reportProgress(this.inventory.status);
    if (this.phase === 'active' && !this.runner) this.inventory.schedule(() => this.markDirty());
  }

  async stop(): Promise<void> {
    this.beginStop();
    await this.finishStop();
    if (this.closeError) throw this.closeError;
  }

  private cancelled = (): boolean => this.phase === 'stopping' || this.phase === 'stopped';

  private markDirty(): void {
    if (this.cancelled()) return;
    this.scheduleReconcile();
    if (this.phase === 'active') {
      void this.ensureRunner().catch((error) => this.handleBackgroundFailure(error));
    }
  }

  private attachWatcherErrorHandler(watcher: DirectoryWatchHandle): void {
    watcher.on?.('error', (error) => this.handleWatcherFailure(error));
  }

  private handleWatcherFailure(error: unknown): void {
    if (this.cancelled()) return;
    if (this.phase === 'starting') {
      this.beginStop(error);
      return;
    }
    this.handleBackgroundFailure(error);
  }

  private async requestScan(): Promise<void> {
    const requestedGeneration = this.scheduleReconcile();
    while (!this.cancelled()) {
      await this.ensureRunner();
      if (this.reconciledGeneration === this.generation
        && this.reconciledGeneration >= requestedGeneration) return;
    }
    throw new DirectoryImportCancelledError();
  }

  private scheduleReconcile(): number {
    this.generation += 1;
    this.dirty = true;
    this.activeAbortController?.abort(new DirectoryImportCancelledError());
    return this.generation;
  }

  private ensureRunner(): Promise<void> {
    if (!this.runner) this.runner = this.runOwnedLoop();
    return this.runner;
  }

  private async runOwnedLoop(): Promise<void> {
    try {
      while (this.dirty && !this.cancelled()) {
        this.dirty = false;
        const generation = this.generation;
        const abortController = new AbortController();
        this.activeAbortController = abortController;
        try {
          const retryImmediately = await this.scanOnce(generation, abortController.signal);
          this.assertCurrent(generation, abortController.signal);
          this.reconciledGeneration = generation;
          if (retryImmediately) this.scheduleReconcile();
        } catch (error) {
          if (error instanceof DirectoryImportCancelledError
            && !this.cancelled() && generation !== this.generation) {
            continue;
          }
          throw error;
        } finally {
          if (this.activeAbortController === abortController) {
            this.activeAbortController = null;
          }
        }
      }
    } finally {
      this.runner = null;
      if (this.dirty && this.phase === 'active') {
        void this.ensureRunner().catch((error) => this.handleBackgroundFailure(error));
      } else if (this.phase === 'active') {
        this.inventory.schedule(() => this.markDirty());
        this.watcher?.poll?.();
      }
    }
  }

  private async validateEnvironment(generation: number, signal: AbortSignal): Promise<void> {
    const [root, destination] = await Promise.all([
      this.dependencies.realpath(this.options.root),
      this.dependencies.canonicalUploadDirectory(),
    ]);
    this.assertCurrent(generation, signal);
    if (root !== this.options.root || destination !== this.options.pinnedUploadDirectory) {
      throw new DirectoryDestinationChangedError();
    }
  }

  private async scanOnce(generation: number, signal: AbortSignal): Promise<boolean> {
    const cancelled = (): boolean => !this.isCurrent(generation, signal);
    const staged: Array<{ candidate: ScanCandidate; prepared: PreparedDirectoryImport }> = [];
    try {
      this.reportProgress({ phase: 'scanning', scannedEntries: 0, mediaFiles: 0, completedFiles: 0, totalFiles: 0, failedFiles: 0 });
      await this.validateEnvironment(generation, signal);
      const scanned = await scanImportDirectory(
        this.options.root,
        this.dependencies,
        cancelled,
        (error) => this.reportFileError(error),
        (progress) => this.reportProgress(progress),
        true,
      );
      const policy = this.options.policy;
      if (policy && this.dependencies.readIdentity) {
        await this.inventory.observe(scanned, this.dependencies.readIdentity, signal);
      }
      this.assertCurrent(generation, signal);
      const { candidates, hashes: nextHashes } = this.inventory.plan(scanned, this.phase === 'starting');
      this.reportProgress({ phase: 'importing', totalFiles: candidates.length });
      if (candidates.length) {
        await this.dependencies.settleWrites();
        this.assertCurrent(generation, signal);
      }

      let retryImmediately = false;
      for (const candidate of candidates) {
        this.assertCurrent(generation, signal);
        let result: DirectoryCandidateResult;
        try {
          result = await this.dependencies.importCandidate({
            sourcePath: candidate.path,
            root: this.options.root,
            name: candidate.name,
            pinnedUploadDirectory: this.options.pinnedUploadDirectory,
            knownFingerprint: this.inventory.fingerprint(candidate.path),
            copy: policy?.copy, maxBytes: policy?.maxBytes,
            knownHashes: nextHashes,
            cancelled,
            signal,
            reportError: (error) => this.reportFileError(error),
          });
        } catch (error) {
          if (cancelled() || error instanceof DirectoryImportCancelledError) {
            throw new DirectoryImportCancelledError();
          }
          if (this.isPerFileError(error)) {
            this.reportFileError(error);
            this.inventory.fail(candidate.path, '无法读取文件，请检查权限和来源');
            this.reportProgress({ ...this.inventory.status, completedFiles: this.progress.completedFiles + 1 });
            continue;
          }
          throw error;
        }
        if (result.status === 'imported') {
          staged.push({ candidate, prepared: result.prepared });
        }
        this.assertCurrent(generation, signal);
        this.reportProgress({ completedFiles: this.progress.completedFiles + 1 });
        if (result.status === 'retry') {
          if (result.retryImmediately && !policy) retryImmediately = true;
          else this.inventory.fail(candidate.path, result.retryImmediately
            ? '文件仍在写入' : '读取或处理失败，请检查文件、权限和剩余空间');
        } else if (result.status === 'unsupported' || result.status === 'duplicate') {
          this.inventory.remember(candidate.path, result.fingerprint,
            result.status === 'duplicate' ? result.contentHash : undefined);
        } else if (result.status === 'imported') {
          if (result.prepared.file.contentHash) nextHashes.add(result.prepared.file.contentHash);
        }
      }

      this.assertCurrent(generation, signal);
      while (staged.length) {
        const publication = staged.shift();
        if (!publication) break;
        await this.publishCandidate(
          generation, signal, publication.candidate, publication.prepared,
        );
      }
      this.assertCurrent(generation, signal);
      this.reportProgress({ phase: 'ready', ...this.inventory.status });
      return retryImmediately;
    } catch (error) {
      if (staged.length) {
        const failures: unknown[] = [];
        for (const { prepared } of staged) {
          try { await this.dependencies.removeFiles(prepared.createdPaths); }
          catch (cleanupError) { failures.push(cleanupError); }
        }
        if (failures.length) {
          throw new AggregateError([error, ...failures], 'directory reconcile cleanup failed');
        }
      }
      throw error;
    }
  }

  private async publishCandidate(
    generation: number,
    signal: AbortSignal,
    candidate: ScanCandidate,
    prepared: PreparedDirectoryImport,
  ): Promise<void> {
    if (!this.isCurrent(generation, signal)) {
      await this.dependencies.removeFiles(prepared.createdPaths);
      throw new DirectoryImportCancelledError();
    }
    const importId = this.dependencies.randomId();
    const folders = relative(this.options.root, candidate.path).split(sep).slice(0, -1);
    const file: DirectoryImportedFile = { importId, ...prepared.file, ...(this.options.policy ? { folders } : {}) };
    this.publications.set(importId, { paths: prepared.createdPaths, state: 'uncommitted' });
    this.inventory.reserve(importId, { path: candidate.path, hash: file.contentHash, fingerprint: prepared.fingerprint });
    if (this.phase === 'starting') {
      this.initialFiles.push(file);
      return;
    }
    if (!this.isCurrent(generation, signal) || this.phase !== 'active'
      || !this.options.onImported({
        watchId: this.watchId, projectId: this.projectId, file,
      })) {
      this.publications.delete(importId);
      await this.dependencies.removeFiles(prepared.createdPaths);
      this.beginStop();
      throw new DirectoryImportCancelledError();
    }
  }

  private isCurrent(generation: number, signal: AbortSignal): boolean {
    return !this.cancelled() && generation === this.generation && !signal.aborted;
  }

  private assertCurrent(generation: number, signal: AbortSignal): void {
    if (!this.isCurrent(generation, signal)) throw new DirectoryImportCancelledError();
  }

  private assertReady(): void {
    if (this.cancelled() || this.reconciledGeneration !== this.generation) {
      throw new DirectoryImportCancelledError();
    }
  }

  private isPerFileError(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES'
      || code === 'EPERM' || code === 'ESTALE';
  }

  private reportFileError(error: unknown): void {
    try {
      this.options.onFileError?.(error);
    } catch {
      // Error reporting must not turn an isolated candidate failure into a watch failure.
    }
  }

  private beginStop(error?: unknown): void {
    if (this.cancelled()) return;
    this.phase = 'stopping';
    this.inventory.clearTimer();
    this.generation += 1;
    this.dirty = false;
    this.activeAbortController?.abort(new DirectoryImportCancelledError());
    try {
      this.watcher?.close();
    } catch (closeError) {
      this.closeError = closeError;
    }
    this.watcher = null;
    if (error !== undefined && this.closeError === undefined) this.closeError = error;
  }

  private async finishStop(): Promise<void> {
    await this.runner?.catch(() => undefined);
    const abandoned = [...this.publications.entries()]
      .filter(([, publication]) => publication.state === 'uncommitted');
    const failures: unknown[] = [];
    for (const [importId, publication] of abandoned) {
      try {
        await this.dependencies.removeFiles(publication.paths);
        if (this.publications.get(importId) === publication) this.publications.set(importId, { ...publication, state: 'rejected' });
      } catch (error) { failures.push(error); }
    }
    this.phase = 'stopped';
    if (failures.length) throw new AggregateError(failures, 'failed to close directory watch');
  }

  private handleBackgroundFailure(error: unknown): void {
    this.beginStop(error);
    void this.finishStop().catch((stopError) => this.reportFatalError(stopError));
    this.reportFatalError(error);
  }

  private reportFatalError(error: unknown): void {
    try {
      this.options.onFatalError?.(error);
    } catch {
      // Fatal reporting must not rethrow into native watcher event dispatch.
    }
  }
}
