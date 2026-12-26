import { basename, join } from 'node:path';
import { readIssuedHandoff, rememberHandoff } from '../../server/resolve/receipt.ts';
import { app, BrowserWindow, dialog, ipcMain, shell, type OpenDialogOptions, type MessageBoxOptions } from 'electron';
import { ografPathIssue, type HandoffProgress, type ResolveRequest } from '../../shared/resolve-handoff.ts';
import { checkHandoffRequest, createHandoff } from '../../server/resolve/handoff.ts';
import { AssemblyError, assembleResolve, findResolve, inspectResolve } from './bridge.ts';

type Handler = Parameters<typeof ipcMain.handle>[1];
type InvokeEvent = Parameters<Handler>[0];

const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9-]{36}$/i.test(id);
const jobKey = (event: InvokeEvent, id: string) => event.sender.id + ':' + id;
const assemblyCodes = new Set([ografPathIssue, 'cancelled', 'missing', 'busy', 'rendering', 'unsupported', 'unavailable', 'verification_failed']);

function validateRequest(request: ResolveRequest) {
  if (!request || typeof request.grantId !== 'string' || typeof request.title !== 'string'
    || !Array.isArray(request.state?.items) || request.state.items.length > 10000
    || [request.includeHiddenTracks, request.fallback, request.direct, request.openInResolve].some(flag => flag !== undefined && typeof flag !== 'boolean')) {
    throw new Error('无效的工程交接请求');
  }
}

// A renderer can be replaced without destroying its WebContents. Its jobs
// must never start Resolve after a crash, a reload or navigation to another page.
function watchOwner(event: InvokeEvent, controller: AbortController) {
  const sender = event.sender;
  const stop = () => controller.abort();
  const navigate = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean) => {
    if (mainFrame && !inPlace) stop();
  };
  sender.once('destroyed', stop);
  sender.once('render-process-gone', stop);
  sender.on('did-start-navigation', navigate);
  if (sender.isDestroyed()) stop();
  return () => {
    sender.off('destroyed', stop);
    sender.off('render-process-gone', stop);
    sender.off('did-start-navigation', navigate);
  };
}

export function installResolveHandlers(trusted: (handler: Handler) => Handler): void {
  const resources = app.isPackaged ? process.resourcesPath : undefined;
  const installation = () => findResolve(resources, link => shell.readShortcutLink(link).target);
  const jobs = new Map<string, AbortController>();
  const checks = new Map<number, { id?: string; controller: AbortController; done: Promise<void> }>();

  async function withJob<T>(event: InvokeEvent, id: string,
    work: (signal: AbortSignal, progress: (update: HandoffProgress) => void) => Promise<T>): Promise<T> {
    if (!validId(id) || jobs.size) throw new Error('已有交接任务或任务编号无效');
    const key = jobKey(event, id);
    const controller = new AbortController();
    const releaseOwner = watchOwner(event, controller);
    const progress = (update: HandoffProgress) => {
      if (!controller.signal.aborted && !event.sender.isDestroyed()) event.sender.send('ae:resolve-progress', id, update);
    };
    jobs.set(key, controller);
    try {
      // Wait for cancelled preflights to release their worker processes before
      // launching an assembly or rendering a new package.
      const pending = [...checks.values()];
      for (const check of pending) check.controller.abort();
      await Promise.all(pending.map(check => check.done));
      controller.signal.throwIfAborted();
      return await work(controller.signal, progress);
    } finally {
      jobs.delete(key);
      releaseOwner();
    }
  }

  // The renderer never supplies executable paths, package roots or output paths.
  ipcMain.handle('ae:resolve-deliver', trusted(async (event, id: string) => {
    return withJob(event, id, async (signal, progress) => {
      const parent = BrowserWindow.fromWebContents(event.sender);
      const choose = async (options: OpenDialogOptions) => {
        const selected = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
        signal.throwIfAborted();
        return selected.canceled ? undefined : selected.filePaths[0];
      };
      const root = await choose({ title: '选择本机生成的 OGraf 交接包', properties: ['openDirectory'] });
      if (!root) return null;
      const profile = app.getPath('userData');
      const manifest = await readIssuedHandoff(profile, root);
      if (manifest.direct) throw new Error('这是达芬奇直出交接包。请打开交接包，在达芬奇中直接导出成片。');
      signal.throwIfAborted();
      const base = await choose({
        title: '选择已关闭 OGraf 图层的达芬奇整片（保留原声）', properties: ['openFile'],
        filters: [{ name: 'MP4', extensions: ['mp4'] }],
      });
      if (!base) return null;
      const directory = await choose({ title: '选择合成后的成片保存目录', properties: ['openDirectory'] });
      if (!directory) return null;
      const filename = basename(base, '.mp4') + '-OGraf-' + id.slice(0, 8) + '.mp4';
      const confirm: MessageBoxOptions = {
        type: 'question', title: '核对底片和原生动画',
        message: manifest.title + ' · ' + manifest.duration + ' 帧 · ' + manifest.fps + ' fps',
        detail: '底片 ' + basename(base) + ' 必须与交接包的时间线一致。请只关闭原生 OGraf 片段，保留回退视频和音轨。后续移动、裁剪的动画不会自动同步。输出到 ' + join(directory, filename),
        buttons: ['取消', '开始合成'], cancelId: 0, defaultId: 0, signal,
      };
      const answer = parent ? await dialog.showMessageBox(parent, confirm) : await dialog.showMessageBox(confirm);
      if (answer.response !== 1) return null;
      signal.throwIfAborted();
      const { deliver } = await import('../../server/resolve/delivery.ts');
      let last = 0;
      await deliver({ profile, root, base, output: join(directory, filename), signal,
        progress(done, total) {
          if (done < total && Date.now() - last < 250) return;
          last = Date.now();
          progress({ phase: done === total ? 'verify' : 'composite', done, total });
        },
      });
      return { filename };
    });
  }));
  ipcMain.handle('ae:resolve-import', trusted(async (event, id: string) => {
    return withJob(event, id, async (signal, progress) => {
      const parent = BrowserWindow.fromWebContents(event.sender);
      const options: OpenDialogOptions = { title: '选择已导出的交接目录并在达芬奇中新建工程', properties: ['openDirectory'] };
      const selected = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
      signal.throwIfAborted();
      if (selected.canceled || !selected.filePaths[0]) return null;
      const target = installation();
      if (!target) throw new Error('未检测到达芬奇或脚本组件');
      const root = selected.filePaths[0];
      const profile = app.getPath('userData');
      const manifest = await readIssuedHandoff(profile, root);
      signal.throwIfAborted();
      return await assembleResolve(target, root, manifest, signal, progress, profile, async project => {
        signal.throwIfAborted();
        const confirm: MessageBoxOptions = {
          type: 'question', title: '续装达芬奇工程', message: '是否继续装配未完成的工程？',
          detail: project, buttons: ['取消', '继续装配'], defaultId: 0, cancelId: 0, signal,
        };
        const answer = parent ? await dialog.showMessageBox(parent, confirm) : await dialog.showMessageBox(confirm);
        return !signal.aborted && answer.response === 1;
      });
    });
  }));
  ipcMain.handle('ae:resolve-check', trusted(async (event, request: ResolveRequest, id?: string) => {
    validateRequest(request);
    if (id !== undefined && !validId(id)) throw new Error('无效的检查编号');
    if (jobs.size) throw new Error('请等当前交接任务结束');
    const senderId = event.sender.id;
    const previous = checks.get(senderId);
    previous?.controller.abort();
    const controller = new AbortController();
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const entry = { id, controller, done };
    checks.set(senderId, entry);
    const releaseOwner = watchOwner(event, controller);
    try {
      // A newer query supersedes the older one, but only one worker per
      // window can actually execute. Cancelled queued checks never start.
      await previous?.done;
      if (event.sender.isDestroyed()) controller.abort();
      controller.signal.throwIfAborted();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90000)]);
      const connection = await inspectResolve(installation(), signal, request.direct).catch(() => 'unavailable');
      signal.throwIfAborted();
      const check = await checkHandoffRequest(request, { resources, signal, progress() {} });
      signal.throwIfAborted();
      return { connection, ...check };
    } finally {
      releaseOwner();
      if (checks.get(senderId) === entry) checks.delete(senderId);
      finish();
    }
  }));
  ipcMain.handle('ae:resolve-cancel', trusted((event, id: string) => {
    if (!validId(id)) return;
    jobs.get(jobKey(event, id))?.abort();
    const check = checks.get(event.sender.id);
    if (check?.id === id) check.controller.abort();
  }));
  ipcMain.handle('ae:resolve-handoff', trusted(async (event, id: string, request: ResolveRequest) => {
    validateRequest(request);
    return withJob(event, id, async (signal, progress) => {
      const { root, manifest, result } = await createHandoff(request, { resources, signal, progress });
      await rememberHandoff(app.getPath('userData'), manifest).catch(() => {
        result.warnings.push('未能保存本机交接凭据，之后需要重新导出');
      });
      if (request.openInResolve) {
        try {
          signal.throwIfAborted();
          const target = installation();
          if (!target) throw new AssemblyError('missing', '找不到达芬奇 21 或脚本组件');
          const mounted = await assembleResolve(target, root, manifest, signal, progress, app.getPath('userData'));
          result.project = mounted.project;
          if (mounted.reviewRetimes) {
            result.assemblyIssue = 'retime_review';
            result.warnings.push('已导入工程，变速片段的源出点与速度需在达芬奇中核对。');
          }
          if (!mounted.drt) result.warnings.push('工程已保存，未能导出 DRT');
        } catch (error) {
          const detail = error instanceof AssemblyError ? error.message
            : signal.aborted ? '装配已取消' : error instanceof Error ? error.message : '未知错误';
          result.assemblyIssue = signal.aborted ? 'cancelled'
            : error instanceof AssemblyError && assemblyCodes.has(error.code) ? error.code : 'verification_failed';
          result.warnings.push('包已保留，未确认达芬奇装配完成。' + detail);
        }
      }
      return result;
    });
  }));
}
