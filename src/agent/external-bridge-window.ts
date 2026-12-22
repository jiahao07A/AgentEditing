import { useSyncExternalStore } from 'react';
import { EditorBridgeRequestError } from './external-bridge-registration';

type WindowState = { editorId: string; ready: boolean; notice?: string; takeOver?: () => void };
const windows = new Map<string, WindowState>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function useBridgeWindow(projectId?: string) {
  return useSyncExternalStore(subscribe, () => projectId ? windows.get(projectId) : undefined);
}

/** Each renderer owns its own state. A background retry may reconnect but never evict a peer. */
export function trackBridgeWindow(projectId: string, editorId: string, signal: AbortSignal) {
  let conflicts = 0;
  let claim = true;
  const publish = (next?: WindowState) => {
    if (next) windows.set(projectId, next);
    else windows.delete(projectId);
    for (const listener of listeners) listener();
  };
  const current = () => !signal.aborted && windows.get(projectId)?.editorId === editorId;
  const takeOver = () => {
    if (!current() || windows.get(projectId)?.takeOver !== takeOver) return;
    claim = true;
    publish({ editorId, ready: false });
  };
  publish({ editorId, ready: false });
  signal.addEventListener('abort', () => {
    if (windows.get(projectId)?.editorId === editorId) publish();
  }, { once: true });
  return {
    reconnectOnly() {
      const retry = !claim;
      claim = false;
      return retry;
    },
    connected() {
      conflicts = 0;
      claim = false;
      if (current()) publish({ editorId, ready: true });
    },
    disconnected(error: unknown) {
      if (!current()) return;
      if (!(error instanceof EditorBridgeRequestError && error.status === 409)) conflicts = 0;
      else conflicts++;
      if (conflicts < 2) {
        publish({ editorId, ready: false });
        return;
      }
      const stale = error instanceof EditorBridgeRequestError && error.reloadRequired;
      const notice = stale
        ? '工程已更新，本窗口暂停接收提案。请保存本地改动后重新打开工程。'
        : '本窗口已暂停接收提案。请先保存其他窗口的改动，再从接入面板接管。';
      publish({ editorId, ready: false, notice, takeOver: stale ? undefined : takeOver });
      return notice;
    },
  };
}
