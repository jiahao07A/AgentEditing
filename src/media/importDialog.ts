import type { WindowWithDirectoryPicker } from './directoryDrop';
import { createImportRun, importControls } from './importRun';
import type { UseDirectoryImportState } from './useDirectoryImport';
import { createImportWatch } from './importWatch';
import type { MediaAsset, MediaFolder } from '../editor/types';
import type { IconName } from '../components/icons';
import { createImportTree, make, size, icon } from './importTree';
import { importableMediaKind } from './mediaProbe';
import { projectDocumentKind } from './projectFile';
import { hasDirectoryEntries } from './directoryDrop';
import { assetSourceKey, sourceKey, type Row } from './importQueue';
import { normalizeMediaName } from './mediaImportConflict';
import { canReferenceLocalMedia, commitImportLimit, importLimits, readImportSettings } from './importOptions';
import { importTemplate } from './importDialogTemplate';
import { createDirectoryScanner, createFolderResolver, type Transfer } from './importScan';
import type { ImportMedia } from './useMediaPoolFileImport';

export interface ImportHost {
  shared?: { label: string; collect: (asset: MediaAsset, folder?: string) => Promise<void> };
  signal: AbortSignal;
  parent?: string;
  folders?: readonly MediaFolder[];
  directoryImport?: UseDirectoryImportState;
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

export async function openImportDialog(host: ImportHost) {
  if (document.querySelector('dialog[data-agent-folders]')) return;
  const dialog = document.createElement('dialog');
  dialog.dataset.agentFolders = '';
  dialog.setAttribute('aria-label', '导入素材');
  dialog.style.cssText =
    'width:min(820px,95vw);height:min(630px,93vh);padding:0;border:1px solid var(--cc-border,#363636);border-radius:6px;background:var(--cc-panel-alt,#212121);font-family:inherit;box-shadow:0 18px 50px rgba(var(--cc-shadow-rgb,0,0,0),.73);margin:auto;overflow:hidden';
  const shell = document.createElement('div');
  shell.style.height = '100%';
  dialog.append(shell);
  const root = shell.attachShadow({ mode: 'open' });
  root.innerHTML = importTemplate;
  const el = importControls(root);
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
  limitInput(el('totalLimit'), total, importLimits.total);
  limitInput(el('videoLimit'), videoLimit, Math.min(importLimits.videos, total));
  let maxScan = scanLimit;
  scanInput.onblur = () => { maxScan = commitImportLimit(scanInput, maxScan); };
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
    if (copyMode()) return host.shared ? '新增素材会复制到工程库，共享夹引用库内副本。' : '新增素材会复制到工程。合并时沿用已有素材。';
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
  const known = new Set<string | symbol>(canReference ? host.assets.filter(asset => !asset.importPending).map(assetSourceKey) : []);
  const rows: Row[] = [],
    problems: string[] = [];
  let skipped = 0,
    scanning = false,
    emptyScan = false,
    matched: Row[] = [];
  const resolveFolder = createFolderResolver(host.create, host.parent);
  const roots = new Set<string>();
  const watch = createImportWatch(root, host.directoryImport, host.folders, host.parent, resolveFolder);
  if (host.shared) {
    const target = root.getElementById('target')!;
    target.textContent = target.title = '导入至共享媒体夹 / ' + host.shared.label;
    for (const kind of ['svg','gif']) {
      kinds.get(kind)!.parentElement!.hidden = true;
      kinds.delete(kind);
    }
  }
  el('watchRoot').onchange = render;
  function distinctRoot(name: string, directory?: File) {
    let candidate = name,
      suffix = 2;
    while (roots.has(normalizeMediaName(candidate))) candidate = name + ' (' + suffix++ + ')';
    roots.add(normalizeMediaName(candidate));
    watch.addRoot(candidate, name, directory);
    return candidate;
  }
  function add(file: File, path: string[]) {
    const kind = importableMediaKind(file);
    if (kind && path.length) watch.record(file, path);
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
    enabled: () => !batch.running && dialog.open,
    distinctRoot,
    anchor: watch.anchor,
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

  const { branch, select, mark, clearTree } = createImportTree(rows, roots, () => scanning, render, watch.removeRoot);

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
      if (seen.has(batchKey) || (el('dedup').checked && canReference && known.has(r.key))) {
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
          (el('dedup').checked ? ' · 疑似重复 ' + duplicates + ' 项' : duplicates ? ' · 重复来源 ' + duplicates + ' 项' : '') +
          (problems.length
            ? ' · 无法读取 ' + problems.length + ' 项（' + problems.slice(0, 3).join('、') + '）'
            : '');
    if (selected.length)
      el('status').textContent += ' · 并发 ' + total + '（视频 ' + videoLimit + '） · ' + storageHint();
    el('info').textContent =
      '将导入 ' + selected.length + ' 项 · ' + size(selected.reduce((n, r) => n + r.file.size, 0));
    for (const id of ['clear', 'folder', 'files'] as const) el(id).disabled = scanning;
    el('clear').disabled = scanning || !(rows.length || skipped || problems.length || emptyScan || watch.hasSources());
    const watching = watch.render(problems.length > 0);
    el('start').textContent = watching ? (selected.length ? '导入并开启监听' : '仅开启监听') : '开始导入';
    el('start').disabled = scanning || (!selected.length && !watching) || blocked()
      || (watching && ![...kinds.values()].some(input => input.checked));
  }
  const batch = createImportRun({
    host, dialog, el, watch, kinds, resolveFolder, copyMode, blocked: () => scanning || blocked(),
  });
  el('start').onclick = () => batch.run(matched.filter((r) => r.selected));
  el('filters').oninput = render;
  el('dedup').onchange = render;
  el('all').onchange = () => select(matched, el('all').checked);
  el('clear').onclick = () => {
    rows.length = problems.length = skipped = 0;
    emptyScan = false;
    clearTree();
    roots.clear();
    watch.clear();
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
      if (!files?.length) {
        if (input === 'dirs') {
          emptyScan = !rows.length;
          watch.addUnidentifiedRoot();
        }
        return cancelPicker();
      }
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
    if (batch.running) e.preventDefault();
  };
  // This modal lives outside React. Invalidate its scanner and pending work
  // immediately when the owning media panel goes away, including paused queues.
  function detach() {
    watch.cancel();
    finishPicker();
    dialog.onclose = null;
    host.signal.removeEventListener('abort', detach);
    batch.dispose();
    close();
    dialog.close();
    dialog.remove();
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
