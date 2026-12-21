import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, relative } from 'node:path';
import { DIRECTORY_SCAN_MAX_DEPTH } from '../shared/directory-scan.ts';
import { realpath } from 'node:fs/promises';
import {
  BrowserWindow,
  dialog,
  ipcMain,
  type OpenDialogOptions,
  type WebContents,
} from 'electron';
import {
  DIRECTORY_IMPORT_CHANNELS,
  isDirectoryImportDisposition,
  isDirectoryWatchPolicy,
  isDirectoryImportOpaqueId,
  isDirectoryImportProjectId,
  normalizeDirectoryImportHashes,
} from '../shared/directory-import.ts';
import { assertTrustedDesktopSenderUrl } from './page-origin.ts';
import { canonicalCurrentUploadDirectory } from '../server/directory-watch-import.ts';
import {
  DirectoryWatchSession,
  type DirectoryWatchSessionOptions,
} from '../server/directory-watch.ts';
import {
  DirectoryWatchController,
  type DirectoryWatchSender,
} from './directory-watch-controller.ts';
import {
  invokeDirectoryWatch,
  reportDirectoryWatchError,
} from './directory-watch-errors.ts';

async function selectImportDirectory(sender: DirectoryWatchSender, expected?: string): Promise<string | null> {
  const parent = BrowserWindow.fromWebContents(sender as WebContents);
  const options: OpenDialogOptions = {
    properties: ['openDirectory'],
    ...(expected ? { defaultPath: expected, title: '确认监听刚才添加的文件夹', buttonLabel: '确认监听' } : {}),
  };
  const selection = parent
    ? await dialog.showOpenDialog(parent, options)
    : await dialog.showOpenDialog(options);
  const selected = selection.filePaths[0];
  if (selection.canceled || !selected) return null;
  if (expected && relative(expected, selected) !== '') throw new Error('directory watch selection mismatch');
  return selected;
}

function createDirectoryWatchSession(options: DirectoryWatchSessionOptions): DirectoryWatchSession {
  return new DirectoryWatchSession(options);
}


export function installDirectoryWatchIpc(trustedOrigin: string): DirectoryWatchController {
  const controller = new DirectoryWatchController({
    selectDirectory: selectImportDirectory,
    realpath,
    canonicalUploadDirectory: canonicalCurrentUploadDirectory,
    randomId: randomUUID,
    createSession: createDirectoryWatchSession,
    reportError: reportDirectoryWatchError,
  });
  ipcMain.handle(DIRECTORY_IMPORT_CHANNELS.start, async (
    event, projectId: unknown, hashes: unknown, policy?: unknown, anchor?: unknown, depth?: unknown,
  ) => {
    assertTrustedDesktopSenderUrl(event.senderFrame?.url ?? '', trustedOrigin);
    const normalizedHashes = normalizeDirectoryImportHashes(hashes);
    if (!isDirectoryImportProjectId(projectId) || !normalizedHashes) {
      throw new Error('invalid directory watch start request');
    }
    let expected: string | undefined;
    if (policy !== undefined) {
      if (!isDirectoryWatchPolicy(policy)) throw new Error('invalid directory watch policy');
      if (anchor !== undefined || policy.baseline.length) {
        if (typeof anchor !== 'string' || !isAbsolute(anchor) || typeof depth !== 'number'
          || !Number.isInteger(depth) || depth < (policy.baseline.length ? 1 : 0) || depth > DIRECTORY_SCAN_MAX_DEPTH + 1) {
          throw new Error('invalid directory watch selection');
        }
        expected = anchor;
        for (let i = 0; i < depth; i++) expected = dirname(expected);
      }
    }
    return invokeDirectoryWatch(
      'start',
      () => controller.start(event.sender, projectId, normalizedHashes, policy, expected),
    );
  });
  ipcMain.handle(DIRECTORY_IMPORT_CHANNELS.cancelStart, async (event, projectId: unknown, requestId?: unknown) => {
    assertTrustedDesktopSenderUrl(event.senderFrame?.url ?? '', trustedOrigin);
    if (!isDirectoryImportProjectId(projectId)) throw new Error('invalid directory watch cancellation');
    if (requestId !== undefined && !isDirectoryImportOpaqueId(requestId)) throw new Error('invalid request id');
    await invokeDirectoryWatch('stop', () => controller.cancelStart(event.sender, projectId, requestId));
  });
  ipcMain.handle(DIRECTORY_IMPORT_CHANNELS.activate, async (event, watchId: unknown) => {
    assertTrustedDesktopSenderUrl(event.senderFrame?.url ?? '', trustedOrigin);
    if (!isDirectoryImportOpaqueId(watchId)) throw new Error('invalid directory watch grant');
    await invokeDirectoryWatch(
      'activate',
      () => controller.activate(event.sender, watchId),
    );
  });
  ipcMain.handle(DIRECTORY_IMPORT_CHANNELS.acknowledge, async (
    event, watchId: unknown, importId: unknown, disposition: unknown,
  ) => {
    assertTrustedDesktopSenderUrl(event.senderFrame?.url ?? '', trustedOrigin);
    if (!isDirectoryImportOpaqueId(watchId)
      || !isDirectoryImportOpaqueId(importId)
      || !isDirectoryImportDisposition(disposition)) {
      throw new Error('invalid directory import acknowledgement');
    }
    await invokeDirectoryWatch(
      'acknowledge',
      () => controller.acknowledge(event.sender, watchId, importId, disposition),
    );
  });
  ipcMain.handle(DIRECTORY_IMPORT_CHANNELS.stop, async (event, watchId: unknown) => {
    assertTrustedDesktopSenderUrl(event.senderFrame?.url ?? '', trustedOrigin);
    if (!isDirectoryImportOpaqueId(watchId)) throw new Error('invalid directory watch grant');
    await invokeDirectoryWatch(
      'stop',
      () => controller.stop(event.sender, watchId),
    );
  });
  return controller;
}
