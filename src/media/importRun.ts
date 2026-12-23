import { canAutoTranscribeBatch } from './upload';
import type { MediaAsset } from '../editor/types';
import { make } from './importTree';
import { importMediaBatch } from './mediaPoolImport';
import { createNameAllocator, schedule, type Row } from './importQueue';
import { isMediaImportCancelled } from './mediaImportConflict';
import { commitImportLimit, importLimits, importSources, prepareImportSource } from './importOptions';
import { yieldUI, type createFolderResolver } from './importScan';
import type { ImportHost } from './importDialog';
import type { createImportWatch } from './importWatch';

interface Job {
  ratio: number;
  task?: Promise<void>;
}

export function importControls(root: ShadowRoot) {
  type Control<K extends string> = K extends 'bar'
    ? HTMLProgressElement
    : K extends 'storage' | 'watchRoot'
      ? HTMLSelectElement
      : K extends 'scanLimit' | 'totalLimit' | 'videoLimit' | 'all' | 'dedup' | 'keep' | 'onDemand' | 'query' | 'max' | 'dirs' | 'loose'
        ? HTMLInputElement
        : K extends 'clear' | 'start' | 'pause' | 'stop' | 'close' | 'cancel' | 'files' | 'folder'
          ? HTMLButtonElement
          : HTMLElement;
  return <K extends string>(id: K) => root.getElementById(id) as Control<K>;
}

interface ImportRunOptions {
  host: ImportHost;
  dialog: HTMLDialogElement;
  el: ReturnType<typeof importControls>;
  watch: ReturnType<typeof createImportWatch>;
  kinds: Map<string, HTMLInputElement>;
  resolveFolder: ReturnType<typeof createFolderResolver>;
  copyMode: () => boolean;
  blocked: () => boolean;
}

export function createImportRun({ host, dialog, el, watch, kinds, resolveFolder, copyMode, blocked }: ImportRunOptions) {
  const tree = el('tree');
  const reserveName = createNameAllocator(host.assets);
  const totalInput = el('totalLimit'), videoInput = el('videoLimit');
  let maxActive = totalInput.valueAsNumber, maxVideos = videoInput.valueAsNumber;
  let running = false, paused = false, stopped = false;
  let resume: (() => void) | null = null;
  function destination(row: Row) {
    return el('keep').checked ? resolveFolder(row.path) : host.parent;
  }
  function uniqueFile(row: Row) {
    const { file, reservedName: name } = row;
    if (!row.prepared)
      row.prepared =
        !copyMode() && name === file.name
          ? file
          : new File([file], name ?? file.name, { type: file.type, lastModified: file.lastModified });
    return row.prepared;
  }
  const batchSize = 50;
  const registered = new Set(host.assets.map((asset) => asset.id).filter(Boolean));
  let successes = 0,
    merged = 0;
  async function run(queue: Row[]) {
    if (host.signal.aborted || running || blocked() || (!queue.length && !watch.enabled())) return;
    running = true;
    paused = stopped = false;
    host.busy(true);
    host.report(null);
    const autoTranscribe = queue.some(row => row.kind === 'video' || row.kind === 'audio')
      ? canAutoTranscribeBatch().catch(() => false) : Promise.resolve(false);
    dialog.style.height = 'min(334px,93vh)';
    for (const id of ['sources', 'filters', 'options', 'watch', 'start', 'close', 'cancel']) el(id).hidden = true;
    for (const id of ['progress', 'stop', 'pause']) el(id).hidden = false;
    el('stage').textContent = '正在导入';
    el('pause').textContent = '暂停';
    el('stop').disabled = el('pause').disabled = false;
    tree.replaceChildren();
    const failed: Row[] = [];
    const active = new Map<Row, Job>(),
      remaining = new Set(queue);
    let done = 0,
      videos = 0,
      dispatcher: ReturnType<typeof schedule>,
      wake: (() => void) | null = null;
    el('limits').hidden = false;
    totalInput.onblur = videoInput.onblur = () => {
      maxActive = commitImportLimit(totalInput, maxActive);
      const ceiling = Math.min(importLimits.videos, maxActive);
      videoInput.max = String(ceiling);
      videoInput.title = '1–' + ceiling + '，不超过总并发';
      maxVideos = commitImportLimit(videoInput, Math.min(maxVideos, ceiling));
      // Recheck capacity immediately, even if all active jobs are waiting on I/O.
      wake?.();
      wake = null;
    };
    const started = performance.now();
    let pausedMs = 0;
    let lastPaint = -Infinity;
    function update(force = false) {
      const now = performance.now();
      if (!force && now - lastPaint < 100) return;
      lastPaint = now;
      if (host.signal.aborted) return;
      let total = done;
      for (const job of active.values()) total += job.ratio;
      const value = queue.length ? total / queue.length : 1;
      el('bar').value = value;
      el('percent').textContent = Math.floor(value * 100) + '%';
      el('info').textContent =
        '本轮 ' +
        done +
        ' / ' +
        queue.length +
        ' · 处理中 ' +
        active.size +
        ' · 累计成功 ' +
        successes +
        ' · 失败 ' +
        failed.length;
      const rate = done / Math.max(0.1, (now - started - pausedMs) / 1000);
      const eta = done === queue.length ? 0 : done >= 3 ? Math.ceil((queue.length - done) / rate) : null;
      el('throughput').textContent = '待派发 ' + (queue.length - done - active.size)
        + ' 项 · 平均 ' + rate.toFixed(1) + ' 项/秒 · '
        + (stopped ? '已停止派发' : paused ? '已暂停' : eta === null ? '估算剩余时间中'
          : '预计剩余 ' + Math.floor(eta / 60) + ' 分 ' + eta % 60 + ' 秒');
      host.progress(value);
    }
    async function importOne(row: Row, job: Job) {
      try {
        const file = uniqueFile(row);
        // Keep the File with its native path separate from the editor display name.
        prepareImportSource(file, el('storage').value, row.file, row.key);
        let cancelled = false,
          asset: MediaAsset | undefined;
        const folder = destination(row);
        const errors = await importMediaBatch({
          files: [file],
          targetFolderId: folder,
          onImport: async (input, progress, lifecycle) => {
            try {
              asset = await host.upload(input, progress, {
                ...lifecycle,
                fromImportDialog: true,
                autoTranscribe,
                deferVideoFrames: el('onDemand').checked,
              });
              if (host.shared) await host.shared.collect(asset, folder);
              return asset;
            } catch (e) {
              cancelled = isMediaImportCancelled(e);
              throw e;
            }
          },
          onMoveAssets: (ids, parent) => {
            // A canonical match must stay in its original folder.
            if (!host.signal.aborted && !registered.has(ids[0])) host.move(ids, parent);
          },
          onProgress: (ratio) => {
            if (!active.has(row) || !Number.isFinite(ratio)) return;
            job.ratio = Math.max(job.ratio, Math.min(0.99, ratio));
            update();
          },
        });
        if (cancelled) throw Error('已取消该文件');
        if (errors.length) throw errors[0];
        if (!asset?.id) throw Error('未收到素材编号');
        if (registered.has(asset.id)) merged++;
        registered.add(asset.id);
        remaining.delete(row);
        successes++;
      } catch (error) {
        failed.push(row);
        dialog.style.height = 'min(426px,93vh)';
        make(tree, 'div', row.label + ' · ' + (error instanceof Error ? error.message : '导入失败'));
      } finally {
        if (row.prepared) importSources.delete(row.prepared);
        active.delete(row);
        dispatcher.release(row);
        // Only one dispatcher waits, regardless of how long other jobs run.
        wake?.();
        wake = null;
        if (row.kind === 'video') videos--;
        done++;
        update();
      }
    }
    update(true);
    const refresh = window.setInterval(() => { if (!paused && !host.signal.aborted) update(); }, 500);
    try {
      dispatcher = schedule(queue, reserveName);
      for (let index = 0; index < queue.length && !stopped; ) {
        if (paused) {
          await Promise.all([...active.values()].map((job) => job.task));
          if (!paused || stopped) continue;
          el('stage').textContent = '已暂停';
          const pauseStart = performance.now();
          update(true);
          await new Promise<void>((resolve) => {
            resume = resolve;
          });
          pausedMs += performance.now() - pauseStart;
          resume = null;
          update(true);
          continue;
        }
        const row = active.size < maxActive && dispatcher.take(videos < maxVideos);
        if (!row) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          continue;
        }
        el('status').textContent =
          '第 ' +
          (Math.floor(index / batchSize) + 1) +
          ' / ' +
          Math.ceil(queue.length / batchSize) +
          ' 批 · ' +
          row.label;
        const job: Job = { ratio: 0 };
        active.set(row, job);
        if (row.kind === 'video') videos++;
        job.task = importOne(row, job);
        update();
        if (++index % batchSize === 0) await yieldUI();
      }
      await Promise.all([...active.values()].map((job) => job.task));
    } finally {
      window.clearInterval(refresh);
      update(true);
      totalInput.onblur = videoInput.onblur = null;
      el('limits').hidden = true;
      running = false;
      if (!host.signal.aborted) {
        host.busy(false);
        host.progress(null);
      }
      for (const id of ['pause', 'stop']) el(id).hidden = true;
      el('close').hidden = false;
      el('cancel').hidden = false;
      el('cancel').textContent = '关闭';
    }
    el('status').textContent =
      done < queue.length
        ? '已停止，剩余 ' + (queue.length - done) + ' 项未开始'
        : failed.length
          ? '本轮已结束，可重试失败项'
          : '导入完成';
    el('stage').textContent =
      done < queue.length
        ? '已停止'
        : failed.length
          ? '部分文件导入失败'
          : '成功处理 ' + successes + ' 项 · 新增 ' + (successes - merged) + ' 项 · 合并 ' + merged + ' 项';
    const pending = [...remaining];
    if (!pending.length && !stopped && !host.signal.aborted && watch.enabled()) {
      const startWatch = async () => {
        el('start').hidden = true;
        el('status').textContent = '请在系统窗口确认监听目录…';
        let success = false;
        let reason = '未确认监听目录。';
        try {
          success = await watch.start(kinds, copyMode(), el('keep').checked, host.signal);
        } catch (error) {
          reason = error instanceof Error ? error.message : '请检查目录访问权限。';
        }
        if (!dialog.open || host.signal.aborted) return;
        el('status').textContent = success ? '监听已开启，新增的匹配素材会自动导入。'
          : '未开启监听。' + reason + ' 已导入的素材会保留。';
        if (!success) {
          el('start').hidden = false;
          el('start').textContent = '重试开启监听';
          el('start').onclick = startWatch;
        }
      };
      await startWatch();
    }
    if (stopped && !pending.length && watch.enabled()) {
      el('status').textContent = '已完成正在处理的文件，未开启监听。';
    }
    if (pending.length) {
      el('start').hidden = false;
      el('start').textContent = done < queue.length ? '继续导入未完成项' : '重试失败项';
      el('start').onclick = () => run(pending);
    }
  }
  el('pause').onclick = () => {
    paused = !paused;
    el('stage').textContent = paused ? '当前任务完成后暂停' : '正在导入';
    el('pause').textContent = paused ? '继续' : '暂停';
    if (!paused) resume?.();
  };
  el('stop').onclick = () => {
    stopped = true;
    el('pause').disabled = true;
    el('stop').disabled = true;
    el('status').textContent = '正在等待已开始的任务完成…';
    resume?.();
  };
  return {
    run,
    get running() { return running; },
    dispose() {
      stopped = true;
      resume?.();
      if (running) {
        host.busy(false);
        host.progress(null);
      }
    },
  };
}
