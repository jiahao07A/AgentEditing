import type { MediaNormalizationStatus } from './upload';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { UseDirectoryImportState } from './useDirectoryImport';
import type { MediaAsset, MediaFolder } from '../editor/types';
import type { t as translate } from '../i18n/locale';
import type { DirectoryScanResult } from './directoryDrop';
import { createFolderResolver, hasImportableDrop } from './importScan';
import { mediaImportErrorMessage } from './mediaImportConflict';
import { openImportDialog } from './importDialog';
import { importSources, prepareImportSource, readImportSettings } from './importOptions';
import { importableMediaKind } from './mediaProbe';
import { projectDocumentKind } from './projectFile';
import { importMediaBatch } from './mediaPoolImport';

interface ImportLifecycle {
  fromImportDialog?: boolean;
  autoTranscribe?: Promise<boolean>;
  deferVideoFrames?: boolean;
  onNormalization?: (status: MediaNormalizationStatus) => void;
  onPlaceholder?: (asset: MediaAsset) => void;
  onAssetUpdated?: (asset: MediaAsset) => void;
  onFailure?: (asset: MediaAsset | null, error: unknown) => void;
}

export type ImportMedia = (
  file: File,
  onProgress?: (ratio: number) => void,
  lifecycle?: ImportLifecycle,
) => Promise<MediaAsset>;

interface UseMediaPoolFileImportOptions {
  projectId: string;
  directoryImport?: UseDirectoryImportState;
  folders?: readonly MediaFolder[];
  assets: readonly MediaAsset[];
  onImport: ImportMedia;
  onMoveAssets: (ids: string[], folderId?: string) => void;
  onCreateFolder: (name: string, parentId?: string) => string;
  setError: (error: string | null) => void;
  t: typeof translate;
}

interface MediaPoolFileImportState {
  busy: boolean;
  uploadRatio: number | null;
  normalizationStatus: MediaNormalizationStatus | null;
  cancelImport: () => void;
  setBusy: (busy: boolean) => void;
  pickFiles: (files: FileList | readonly File[] | null, folderId?: string) => Promise<boolean>;
  pickDirectory: (folderId?: string) => Promise<void>;
  handleDrop: (transfer: DataTransfer, folderId?: string) => Promise<void>;
}

function isPickerCancellation(reason: unknown): boolean {
  return reason instanceof Error && reason.name === 'AbortError';
}

type PickFiles = MediaPoolFileImportState['pickFiles'];
export function materializeDirectoryFolders(
  result: DirectoryScanResult,
  parentFolderId: string | undefined,
  createFolder: (name: string, parentId?: string) => string,
): readonly (string | undefined)[] {
  const resolveFolder = createFolderResolver(createFolder, parentFolderId);
  result.directories.forEach(path => resolveFolder(path));
  return result.folderPaths.map(path => resolveFolder(path));
}

export function useMediaPoolFileImport(options: UseMediaPoolFileImportOptions): MediaPoolFileImportState {
  const { onImport, onMoveAssets, onCreateFolder, setError, t } = options;
  const operation = useRef<AbortController | null>(null);
  const dialogOwner = useRef<AbortController | null>(null);
  const [normalizationStatus, setNormalizationStatus] = useState<MediaNormalizationStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploadRatio, setUploadRatio] = useState<number | null>(null);
  const cancelImport = useCallback(() => operation.current?.abort(), []);
  useEffect(() => () => {
    operation.current?.abort();
    operation.current = null;
    dialogOwner.current?.abort();
    dialogOwner.current = null;
    setBusy(false);
    setUploadRatio(null);
    setNormalizationStatus(null);
  }, [options.projectId]);
  const importFiles = useCallback(async (files: File[], folderId?: string) => {
    if (operation.current) return false;
    const controller = new AbortController();
    operation.current = controller;
    const { signal } = controller;
    // A user stop still lets the active file settle. A detached project owns
    // neither the current folder nor the status messages of the next one.
    const current = () => operation.current?.signal === signal;
    setBusy(true);
    setError(null);
    setUploadRatio(0);
    try {
      const completionErrors = await importMediaBatch({
        files, signal, targetFolderId: folderId, onImport,
        onMoveAssets: (ids, parent) => { if (current()) onMoveAssets(ids, parent); },
        onNormalization: (status) => { if (current()) setNormalizationStatus(status); },
        onProgress: (ratio) => { if (current()) setUploadRatio((value) => Math.max(value ?? 0, ratio)); },
      });
      if (!current()) return false;
      if (completionErrors.length) throw completionErrors[0];
      setUploadRatio(1);
      return true;
    } catch (reason) {
      if (current()) setError(isPickerCancellation(reason) ? t('已取消导入；已开始的文件已处理完成。') : mediaImportErrorMessage(reason));
      return false;
    } finally {
      if (current()) {
        operation.current = null;
        setBusy(false);
        setUploadRatio(null);
        setNormalizationStatus(null);
      }
    }
  }, [onImport, onMoveAssets, setError, t]);
  const importDocument = useCallback(async (list: File[], folderId?: string, storage: string = readImportSettings().storage) => {
    if (list.length && list.every(file => projectDocumentKind(file))) {
      if (!window.confirm(t('将所选文件作为工程文档导入素材库？'))) return false;
      try {
        for (const file of list) prepareImportSource(file, storage);
        return await importFiles(list, folderId);
      } catch (reason) {
        setError(mediaImportErrorMessage(reason));
        return false;
      } finally {
        for (const file of list) importSources.delete(file);
      }
    }
    if (list.length) setError(t('已跳过 {n} 个不支持的文件。', { n: list.length }));
    return false;
  }, [importFiles, setError, t]);
  const showImport = useCallback((parent?: string, transfer?: DataTransfer | { files: File[] }) =>
    openImportDialog({
      signal: (dialogOwner.current ??= new AbortController()).signal,
      parent, transfer, folders: options.folders, directoryImport: options.directoryImport,
      assets: options.assets, upload: onImport, create: onCreateFolder, move: onMoveAssets,
      busy: setBusy, progress: setUploadRatio, report: setError,
      importDocument: (files, storage) => importDocument(files, parent, storage),
    }), [options.assets, options.directoryImport, options.folders, onImport, onCreateFolder, onMoveAssets, setError, importDocument]);
  const pickFiles = useCallback<PickFiles>(async (files, folderId) => {
    const list = Array.from(files ?? []);
    if (list.some(importableMediaKind)) {
      await showImport(folderId, { files: list });
      return true;
    }
    return importDocument(list, folderId);
  }, [showImport, importDocument]);
  return {
    busy, setBusy, uploadRatio, normalizationStatus, cancelImport,
    pickFiles,
    pickDirectory: (parent) => showImport(parent),
    handleDrop: async (transfer, parent) => {
      if (hasImportableDrop(transfer)) {
        await showImport(parent, transfer);
      } else if (transfer.files?.length) {
        await importDocument(Array.from(transfer.files), parent);
      }
    },
  };
}
