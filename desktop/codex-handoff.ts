import { app, BrowserWindow, dialog, ipcMain, shell, type WebContents } from 'electron';
import { codexHandoffUrl, type CodexHandoff } from '../shared/codex-handoff.ts';
import { isIsolatedDevProfile } from '../server/runtime-profile.ts';
import { assertTrustedDesktopSenderUrl } from './page-origin.ts';

export function installCodexHandoff(origin: string): void {
  const selected = new WeakMap<WebContents, string>();
  ipcMain.handle('openchatcut:codex', async (event, operation: unknown, request?: CodexHandoff, workspace?: string) => {
    const frame = event.senderFrame;
    if (!frame || frame !== event.sender.mainFrame) throw Error('Untrusted frame');
    assertTrustedDesktopSenderUrl(frame.url, origin);
    if (operation === 'detect') return !!app.getApplicationNameForProtocol('codex://new');
    if (operation === 'choose') {
      const parent = BrowserWindow.fromWebContents(event.sender);
      if (!parent) return null;
      const result = await dialog.showOpenDialog(parent, { title: '选择受信任的 Codex 工作目录', properties: ['openDirectory'] });
      const path = result.filePaths[0];
      if (!path || result.canceled || /^[\\/]{2}/.test(path)) return null;
      selected.set(event.sender, path);
      return path;
    }
    if (operation !== 'open' || !request || (workspace !== undefined && workspace !== selected.get(event.sender))) {
      throw Error('Invalid request');
    }
    const url = codexHandoffUrl(request, new URL(frame.url).hash, isIsolatedDevProfile(), workspace);
    await shell.openExternal(url);
    return true;
  });
}
