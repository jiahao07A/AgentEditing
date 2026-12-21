import { DIRECTORY_SCAN_MAX_DEPTH, DIRECTORY_SCAN_MAX_FILES } from '../../shared/directory-scan';
import type { DirectoryImportMediaKind } from '../../shared/directory-import';
import type { MediaFolder } from '../editor/types';
import { sourceKey } from './importQueue';
import type { createFolderResolver } from './importScan';
import type { UseDirectoryImportState, WatchPlacement } from './useDirectoryImport';

function destinationName(folders: readonly MediaFolder[], parent?: string) {
  const path: string[] = [];
  const seen = new Set<string>();
  while (parent && !seen.has(parent)) {
    seen.add(parent);
    const folder = folders.find(item => item.id === parent);
    if (!folder) break;
    path.unshift(folder.name);
    parent = folder.parentId;
  }
  return ['素材池', ...path].join(' / ');
}

// Keep the active watch independent of the modal, File objects and scan results.
function placementFor(
  label: string, summary: string, keep: boolean, parent: string | undefined, nativeRoot: string | undefined,
  resolveFolder: ReturnType<typeof createFolderResolver>,
): WatchPlacement {
  return {
    summary,
    parent,
    key: file => nativeRoot ? sourceKey(file.name, file.size, Math.trunc(file.sourceModifiedAt),
      [nativeRoot, ...file.folders ?? [], file.name].join('/')) : undefined,
    target: (directory, file, exists) => keep
      ? resolveFolder([label || directory, ...file.folders ?? []], exists) : parent,
  };
}

export function createImportWatch(
  root: ShadowRoot, state: UseDirectoryImportState | undefined,
  folders: readonly MediaFolder[] = [], parent: string | undefined,
  resolveFolder: ReturnType<typeof createFolderResolver>,
) {
  const target = root.getElementById('target')!;
  const destination = destinationName(folders, parent);
  target.textContent = target.title = '导入至 ' + destination;
  const section = root.getElementById('watch')!;
  const select = root.getElementById('watchRoot') as HTMLSelectElement;
  const hint = root.getElementById('watchHint')!;
  const controller = new AbortController();
  const enabled = () => !select.disabled && !!select.value;
  const sources = new Map<string, {
    name: string; baseline: string[]; file?: File; depth: number; tooDeep?: boolean;
  }>();
  function addRoot(label: string, name: string, directory?: File) {
    sources.set(label, { name, baseline: [], file: directory, depth: 0 });
  }
  function anchor(file: File, path: string[]) {
    const source = sources.get(path[0]);
    if (source && (!source.file || source.depth === 0)) {
      source.file = file;
      source.depth = path.length;
    }
  }
  function record(file: File, path: string[]) {
    const source = sources.get(path[0]);
    if (!source) return;
    anchor(file, path);
    if (path.length > DIRECTORY_SCAN_MAX_DEPTH + 1) source.tooDeep = true;
    source.baseline.push([...path.slice(1), file.name].join('/'));
  }
  function render(incomplete: boolean) {
    section.hidden = !sources.size;
    const previous = select.value;
    select.replaceChildren(new Option('关闭（一次性导入）', ''));
    for (const [label, source] of sources) {
      const option = new Option(source.name ? '监听 ' + label : '另选目录，从确认时开始监听', label);
      option.disabled = source.baseline.length > DIRECTORY_SCAN_MAX_FILES || !!source.tooDeep;
      if (option.disabled) option.text += '（超过监听上限）';
      select.add(option);
    }
    const blocked = state?.busy || state?.activeWatch ? '请先在更多操作中停止现有监听。'
      : !state?.startSelected ? '持续监听需要支持此功能的桌面版。'
      : incomplete ? '部分文件无法读取，请重新添加目录后再开启监听。' : '';
    select.disabled = !!blocked;
    if (!blocked && [...select.options].some(option => option.value === previous && !option.disabled)) {
      select.value = previous;
    }
    hint.textContent = blocked || (enabled()
      ? '确认目录后，本工程打开期间自动导入子目录在内的新增素材，沿用筛选、存储和目录设置。已有文件不会补导。'
      : '可选一个文件夹，自动导入新增素材。');
    return enabled();
  }
  async function start(kinds: Map<string, HTMLInputElement>, copy: boolean, keep: boolean, signal: AbortSignal) {
    if (!enabled() || !state?.startSelected || signal.aborted || controller.signal.aborted) return false;
    const label = select.value === '/' ? '' : select.value;
    const source = sources.get(select.value);
    if (!source) return false;
    let nativePath: string | undefined;
    if (source.file) {
      try { nativePath = window.openChatCutDesktop?.getPathForFile(source.file); } catch { /* No native access */ }
      if (!nativePath) throw new Error('无法取得监听目录的本机路径，请重新添加文件夹。');
    }
    const normalized = nativePath?.replaceAll('\\', '/');
    const nativeRoot = source.depth ? normalized?.split('/').slice(0, -source.depth).join('/') : normalized;
    const types = [...kinds].filter(([, input]) => input.checked);
    const query = (root.getElementById('query') as HTMLInputElement).value.trim().toLowerCase();
    const max = Number((root.getElementById('max') as HTMLInputElement).value);
    const summary = [destination, keep ? '保留目录结构' : '平铺', copy ? '复制到工程' : '引用原片',
      types.map(([, input]) => input.parentElement?.textContent).join('、'), query, max > 0 ? '≤ ' + max + ' MB' : '',
    ].filter(Boolean).join(' · ');
    return state.startSelected({
      anchor: source.file, depth: source.depth,
      policy: {
        baseline: source.baseline, requestId: crypto.getRandomValues(new Uint32Array(4)).join('-'),
        sourceName: source.name || undefined, captureOnStart: !source.name,
        label: label || '新增素材', kinds: types.map(([kind]) => kind as DirectoryImportMediaKind),
        query, maxBytes: max > 0 ? max * 1048576 : 0, copy,
      },
    }, placementFor(label, summary, keep, parent, nativeRoot, resolveFolder), controller.signal);
  }
  return {
    render, enabled, start, addRoot, anchor, record,
    hasSources: () => sources.size > 0,
    removeRoot: (name: string) => sources.delete(name),
    addUnidentifiedRoot: () => addRoot('/', ''),
    clear: () => sources.clear(),
    cancel: () => controller.abort(),
  };
}
