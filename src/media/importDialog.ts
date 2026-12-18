import type { WindowWithDirectoryPicker } from './directoryDrop';
import { canAutoTranscribeBatch } from './upload';
import type { MediaAsset } from '../editor/types';
import type { IconName } from '../components/icons';
import { createImportTree, make, size, icon } from './importTree';
import { importMediaBatch } from './mediaPoolImport';
import { importableMediaKind } from './mediaProbe';
import { projectDocumentKind } from './projectFile';
import { hasDirectoryEntries } from './directoryDrop';
import { createNameAllocator, schedule, sourceKey, type Row } from './importQueue';
import { isMediaImportCancelled, normalizeMediaName } from './mediaImportConflict';
import { canReferenceLocalMedia, commitImportLimit, importLimits, readImportSettings, importSources, prepareImportSource } from './importOptions';
import { importTemplate } from './importDialogTemplate';
import { createDirectoryScanner, createFolderResolver, yieldUI, type Transfer } from './importScan';
import type { ImportMedia } from './useMediaPoolFileImport';

interface ImportHost {
  signal: AbortSignal;
  parent?: string;
  transfer?: Transfer;
  assets: readonly MediaAsset[];
  create(name: string, parent?: string): string;
  move(ids: string[], parent?: string): void;
  upload: ImportMedia;
  busy(value: boolean): void;
  progress(value: number | null): void;
  report(error: string | null): void;
  importDocument(files: File[], storage: string): Promise<boolean>;
}

interface Job {
  ratio: number;
  task?: Promise<void>;
}

export async function openImportDialog(host: ImportHost) {
  if (document.querySelector('dialog[data-agent-folders]')) return;
  const dialog = document.createElement('dialog');
  dialog.dataset.agentFolders = '';
  dialog.setAttribute('aria-label', '导入本地素材');
  dialog.style.cssText =
    'width:min(820px,95vw);height:min(630px,93vh);padding:0;border:1px solid var(--cc-border,#363636);border-radius:6px;background:var(--cc-panel-alt,#212121);font-family:inherit;box-shadow:0 18px 50px rgba(var(--cc-shadow-rgb,0,0,0),.73);margin:auto;overflow:hidden';
  const shell = document.createElement('div');
  shell.style.height = '100%';
  dialog.append(shell);
  const root = shell.attachShadow({ mode: 'open' });
  root.innerHTML = importTemplate;
  type Control<K extends string> = K extends 'bar'
    ? HTMLProgressElement
    : K extends 'storage'
      ? HTMLSelectElement
      : K extends 'scanLimit' | 'totalLimit' | 'videoLimit' | 'all' | 'dedup' | 'keep' | 'onDemand' | 'query' | 'max' | 'dirs' | 'loose'
        ? HTMLInputElement
        : K extends 'clear' | 'start' | 'pause' | 'stop' | 'close' | 'cancel' | 'files' | 'folder'
          ? HTMLButtonElement
          : HTMLElement;
  const el = <K extends string>(id: K) => root.getElementById(id) as Control<K>;
  const desktop = window.openChatCutDesktop;
  const canReference = canReferenceLocalMedia();
  const { scan: scanLimit, total, videos: videoLimit, storage } = readImportSettings();
  function limitInput(input: HTMLInputElement, value: number, max: number) {
    input.value = String(value);
    input.max = String(max);
    input.title = '1–' + max + '，回车或移开焦点生效';
    input.onkeydown = (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        input.blur();
      }
    };
    return input;
  }
  const scanInput = limitInput(el('scanLimit'), scanLimit, importLimits.scan);
  const totalInput = limitInput(el('totalLimit'), total, importLimits.total);
  const videoInput = limitInput(el('videoLimit'), videoLimit, Math.min(importLimits.videos, total));
  let maxScan = scanLimit;
  scanInput.onblur = () => { maxScan = commitImportLimit(scanInput, maxScan); };
  let maxActive = total;
  let maxVideos = videoLimit;
  const requiresBridge = !canReference && (storage === 'reference' || !!desktop);
  el('storage').value = storage;
  el('storageChoice').hidden = !canReference && !requiresBridge;
  let missingPaths = 0;
  const blocked = () => el('storage').value !== 'copy' && (requiresBridge || missingPaths > 0);
  if (canReference) el('dedup').parentElement!.title = '按原片路径、大小和修改时间判断';
  function copyMode() {
    return canReference && el('storage').value === 'copy';
  }
  function storageHint() {
    if (missingPaths && !copyMode()) return '有 ' + missingPaths + ' 项无法获取原片路径，请重新选择或明确选择复制到工程。';
    if (blocked()) return '仅引用原片需要桌面接口。请重启桌面版或手动选择复制。';
    if (!canReference) return '浏览器会上传副本。可在桌面版引用原片。';
    if (copyMode()) return '新增素材会复制到工程。合并时沿用已有素材。';
    return el('storage').value === 'reference'
      ? '原片只引用，无法引用时报错。请勿移动原片。转码和云备份设置仍适用于衍生文件。'
      : '请保留原片位置。无法获取路径时请手动选择复制。';
  }
  el('storage').onchange = render;
  const tree = el('tree');
  for (const [id, name] of Object.entries({
    folder: 'folderPlus',
    files: 'plus',
    clear: 'trash',
    close: 'x',
    search: 'search',
  }))
    el(id).prepend(icon(name as IconName));
  const kinds = new Map<string, HTMLInputElement>();
  for (const [kind, title] of Object.entries({
    video: '视频',
    audio: '音频',
    image: '图片',
    gif: 'GIF',
    svg: 'SVG',
  })) {
    const label = make(el('types'), 'label');
    const box = make(label, 'input');
    box.type = 'checkbox';
    box.checked = true;
    label.append(title);
    kinds.set(kind, box);
  }
  function fileKey(file: File) {
    let path;
    if (canReference) {
      try {
        path = desktop?.getPathForFile?.(file);
      } catch {}
      // Unknown desktop paths must reach the selected storage policy.
      if (!path) return Symbol();
    }
    return sourceKey(file.name, file.size, file.lastModified, path);
  }
  const known = new Set<string | symbol>(
    host.assets.map((a) =>
      canReference && a.copySourceKey
        ? a.copySourceKey
        : sourceKey(a.sourceFilename || a.name, a.sourceSize, a.sourceModifiedAt, a.originalFilePath),
    ),
  );
  const reserveName = createNameAllocator(host.assets);
  const rows: Row[] = [],
    problems: string[] = [];
  let skipped = 0,
    scanning = false,
    emptyScan = false,
    matched: Row[] = [],
    running = false,
    paused = false,
    stopped = false,
    resume: (() => void) | null = null;
  const resolveFolder = createFolderResolver(host.create, host.parent);
  const roots = new Set<string>();
  function distinctRoot(name: string) {
    let candidate = name,
      suffix = 2;
    while (roots.has(normalizeMediaName(candidate))) candidate = name + ' (' + suffix++ + ')';
    roots.add(normalizeMediaName(candidate));
    return candidate;
  }
  function add(file: File, path: string[]) {
    const kind = importableMediaKind(file);
    if (
      !kind ||
      !kinds.has(kind) ||
      !file.size ||
      /[\\/\0]/.test(file.name) ||
      path.some((p) => !p || p === '.' || p === '..' || /[\\/\0]/.test(p))
    ) {
      skipped++;
      return;
    }
    rows.push({ file, path, kind, selected: true, key: fileKey(file), label: [...path, file.name].join('/') });
  }
  // A native directory input emits change only after Chromium has enumerated
  // the entire tree. Show the wait state before opening it, without guessing
  // when the OS picker closed or displaying an invented completion percentage.
  let waitingSince: number | undefined;
  let waitingTimer: number | undefined;
  function showDirectoryProgress(waiting: boolean) {
    for (const id of ['clear', 'folder', 'files', 'start'] as const) el(id).disabled = true;
    tree.replaceChildren();
    tree.setAttribute('aria-busy', 'true');
    const empty = make(tree, 'div');
    empty.id = 'empty';
    const title = waiting ? '正在读取目录…' : '正在扫描文件…';
    make(empty, 'strong', title);
    const progress = make(empty, 'progress');
    progress.setAttribute('aria-label', title);
    make(empty, 'small', waiting
      ? '等待系统返回文件列表。大型目录可能需要较长时间。'
      : '正在检查文件信息，可随时取消');
    el('status').textContent = waiting ? '正在读取目录 · 等待系统返回文件列表' : '正在读取目录…';
    el('info').textContent = waiting ? '已等待 0 秒' : '已找到 ' + rows.length + ' 项素材';
  }
  function finishPicker() {
    window.clearInterval(waitingTimer);
    waitingTimer = undefined;
    waitingSince = undefined;
    tree.removeAttribute('aria-busy');
  }
  function beginPicker() {
    waitingSince = performance.now();
    showDirectoryProgress(true);
    waitingTimer = window.setInterval(() => {
      if (waitingSince === undefined) return;
      const seconds = Math.floor((performance.now() - waitingSince) / 1000);
      el('info').textContent = '已等待 ' + seconds + ' 秒';
      if (seconds >= 5) el('status').textContent = '系统仍在准备文件列表 · 下次可直接拖入文件夹，边读取边查看进度';
    }, 250);
  }
  function cancelPicker() {
    finishPicker();
    if (dialog.open && !scanning) render();
  }
  const { scan, collect, close } = createDirectoryScanner({
    concurrency: () => maxScan,
    onSkip: () => { skipped++; },
    enabled: () => !running && dialog.open,
    distinctRoot,
    add,
    problems,
    status(count) {
      el('status').textContent = '正在扫描 · 已检查 ' + count + ' 项 · 已过滤 ' + skipped + ' 项';
      el('info').textContent = '已找到 ' + rows.length + ' 项素材';
    },
    onScanning(value) {
      scanning = value;
      emptyScan = !value && !rows.length && !skipped && !problems.length;
      finishPicker();
      if (value) showDirectoryProgress(false);
      else render();
    },
  });

  const { branch, select, mark, clearTree } = createImportTree(rows, roots, () => scanning, render);

  function render() {
    if (scanning || waitingSince !== undefined) return;
    const query = el('query').value.trim().toLowerCase(),
      max = Number(el('max').value) * 1048576;
    const seen = new Set();
    let duplicates = 0;
    matched = rows.filter((r) => {
      if (!kinds.get(r.kind)?.checked || (max > 0 && r.file.size > max) || (query && !r.label.toLowerCase().includes(query)))
        return false;
      // Browser metadata cannot distinguish different loose files. Let the host
      // compare their content, even if names, sizes and timestamps coincide.
      const batchKey = canReference ? r.key : r.file;
      if (el('dedup').checked && ((canReference && known.has(r.key)) || seen.has(batchKey))) {
        duplicates++;
        return false;
      }
      seen.add(batchKey);
      return true;
    });
    const selected = matched.filter((r) => r.selected);
    missingPaths = canReference ? selected.filter(row => typeof row.key === 'symbol').length : 0;
    mark(el('all'), matched);
    const scroll = tree.scrollTop;
    tree.replaceChildren();
    branch(tree, matched, 0);
    if (!matched.length) {
      const empty = make(tree, 'div');
      empty.id = 'empty';
      empty.append(icon(rows.length ? 'search' : 'upload', 32));
      const noFiles = emptyScan ? '所选文件夹为空' : skipped || problems.length ? '没有可导入的素材' : '拖入文件或多个文件夹';
      make(empty, 'strong', rows.length ? '没有匹配的素材' : noFiles);
      make(empty, 'small', rows.length ? '请调整搜索条件、类型或大小限制' : '也可以用上方按钮分次添加，确认后再导入');
    }
    tree.scrollTop = scroll;
    el('status').textContent = !rows.length && !skipped && !problems.length
        ? '支持视频、音频和图片，自动跳过附带数据文件。'
        : '匹配 ' +
          matched.length +
          ' / ' +
          rows.length +
          ' 项 · 已过滤 ' +
          skipped +
          ' 项' +
          (el('dedup').checked ? ' · 疑似重复 ' + duplicates + ' 项' : '') +
          (problems.length
            ? ' · 无法读取 ' + problems.length + ' 项（' + problems.slice(0, 3).join('、') + '）'
            : '');
    if (selected.length)
      el('status').textContent += ' · 并发 ' + maxActive + '（视频 ' + maxVideos + '） · ' + storageHint();
    el('info').textContent =
      '将导入 ' + selected.length + ' 项 · ' + size(selected.reduce((n, r) => n + r.file.size, 0));
    for (const id of ['clear', 'folder', 'files'] as const) el(id).disabled = scanning;
    el('clear').disabled = scanning || !(rows.length || skipped || problems.length);
    el('start').disabled = scanning || !selected.length || blocked();
  }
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
    if (host.signal.aborted || running || scanning || blocked() || !queue.length) return;
    running = true;
    paused = stopped = false;
    host.busy(true);
    host.report(null);
    const autoTranscribe = queue.some(row => row.kind === 'video' || row.kind === 'audio')
      ? canAutoTranscribeBatch().catch(() => false) : Promise.resolve(false);
    dialog.style.height = 'min(334px,93vh)';
    for (const id of ['sources', 'filters', 'options', 'start', 'close', 'cancel']) el(id).hidden = true;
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
      const value = total / queue.length;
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
        const errors = await importMediaBatch({
          files: [file],
          targetFolderId: destination(row),
          onImport: async (input, progress, lifecycle) => {
            try {
              asset = await host.upload(input, progress, {
                ...lifecycle,
                fromImportDialog: true,
                autoTranscribe,
                deferVideoFrames: el('onDemand').checked,
              });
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
  el('start').onclick = () => run(matched.filter((r) => r.selected));
  el('filters').oninput = render;
  el('dedup').onchange = render;
  el('all').onchange = () => select(matched, el('all').checked);
  el('clear').onclick = () => {
    rows.length = problems.length = skipped = 0;
    emptyScan = false;
    clearTree();
    roots.clear();
    render();
  };
  let compatibilityPicker = false;
  for (const [button, input] of [
    ['folder', 'dirs'],
    ['files', 'loose'],
  ] as const) {
    el(button).onclick = async () => {
      if (input === 'loose') return el(input).click();
      beginPicker();
      const picker = (window as WindowWithDirectoryPicker).showDirectoryPicker;
      if (desktop || !picker || compatibilityPicker) return el(input).click();
      try {
        const handle = await picker.call(window, { mode: 'read' });
        if (!dialog.open) return;
        await scan([], [handle]);
      } catch (error) {
        if (!dialog.open) return;
        finishPicker();
        if (error instanceof Error && error.name === 'AbortError') render();
        else {
          compatibilityPicker = true;
          render();
          el('status').textContent = '无法打开目录，请再次点击“添加文件夹”使用兼容选择器，或拖入文件夹。';
        }
      }
    };
    el(input).oncancel = cancelPicker;
    el(input).onchange = () => {
      const files = el(input).files;
      if (!files?.length) return cancelPicker();
      if (input === 'dirs') {
        // Keep the FileList alive until even a queued scan has consumed it.
        return scan(files).finally(() => { el(input).value = ''; });
      }
      const selected = Array.from(files);
      el(input).value = '';
      if (
        input === 'loose' &&
        !rows.length &&
        selected.every(file => !importableMediaKind(file) && projectDocumentKind(file))
      ) {
        dialog.close();
        return host.importDocument(selected, el('storage').value);
      }
      return scan(selected);
    };
  }
  dialog.ondragover = (e) => {
    e.preventDefault();
    e.stopPropagation();
    tree.classList.add('drag');
  };
  dialog.ondragleave = () => tree.classList.remove('drag');
  dialog.ondrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    tree.classList.remove('drag');
    if (waitingSince !== undefined || el('sources').hidden || !e.dataTransfer) return;
    const selected = Array.from(e.dataTransfer.files ?? []);
    if (!rows.length && !scanning && selected.length && !hasDirectoryEntries(e.dataTransfer)
        && selected.every(file => !importableMediaKind(file) && projectDocumentKind(file))) {
      dialog.close();
      void host.importDocument(selected, el('storage').value);
      return;
    }
    void collect(e.dataTransfer);
  };
  dialog.onkeydown = (e) => e.stopPropagation();
  dialog.oncancel = (e) => {
    if (running) e.preventDefault();
  };
  // This modal lives outside React. Invalidate its scanner and pending work
  // immediately when the owning media panel goes away, including paused queues.
  function detach() {
    finishPicker();
    dialog.onclose = null;
    host.signal.removeEventListener('abort', detach);
    stopped = true;
    resume?.();
    close();
    dialog.close();
    dialog.remove();
    if (running) {
      host.busy(false);
      host.progress(null);
    }
  }
  host.signal.addEventListener('abort', detach);
  dialog.onclose = detach;
  el('close').onclick = () => dialog.close();
  el('cancel').onclick = () => dialog.close();
  document.body.append(dialog);
  dialog.showModal();
  render();
  if (host.transfer) return collect(host.transfer);
}
