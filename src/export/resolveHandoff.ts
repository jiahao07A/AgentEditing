import { t } from '../i18n/locale';
import type { HandoffProgress, ResolveRequest, HandoffResult } from '../../shared/resolve-handoff';
import type { TimelineState } from '../editor/types';
import type { ExportProgress } from './exportWorkflowTypes';

export interface ResolveOptions {
  fallback: boolean;
  openInResolve: boolean;
  direct?: boolean;
}

export function handoffRequest(state: TimelineState, title: string, grantId: string,
  includeHiddenTracks: boolean, options: ResolveOptions): ResolveRequest {
  // Only the active sequence and referenced pool metadata belong to the desktop request.
  const used = new Set(state.items.map(item => item.src).filter(Boolean));
  const sourceIds = new Set(state.items.map(item => item.sourceAssetId).filter(Boolean));
  return {
    title, grantId, includeHiddenTracks, ...options,
    state: { ...state, assets: state.assets?.filter(asset => sourceIds.has(asset.id) || (asset.src && used.has(asset.src))) },
  };
}

const phases = {
  preflight: ['核对素材', 0, 5], compile: ['编译动效', 5, 20], fallback: ['渲染透明 MOV', 20, 60],
  prepare: ['准备直出动画', 20, 65],
  carrier: ['生成占位视频', 60, 65], package: ['校验交接包', 65, 70], connect: ['连接达芬奇', 70, 75],
  import: ['导入时间线', 75, 80], mount: ['装配动画', 80, 99], composite: ['正在合成原生动画', 0, 99],
  verify: ['回读达芬奇工程', 99, 100],
} as const;

export function resolveProgress(current: ExportProgress, update: HandoffProgress): ExportProgress {
  const [name, from, to] = phases[update.phase];
  const start = update.mixed && update.phase === 'prepare' ? 40 : from;
  const end = update.mixed && update.phase === 'fallback' ? 40 : to;
  const fraction = update.frames ? update.frames.done / Math.max(update.frames.total, 1) : 0;
  const ratio = (update.done + fraction) / Math.max(update.total, 1);
  return {
    ...current, processedFrames: update.phase === 'prepare' ? update.done : update.frames?.done,
    totalFrames: update.phase === 'prepare' ? update.total : update.frames?.total,
    phase: 'rendering', percent: Math.max(current.percent, Math.floor(start + (end - start) * ratio)),
    detail: t(name) + (update.total > 1 ? ` · ${update.done}/${update.total}` : ''),
  };
}

export async function runResolveHandoff(request: ResolveRequest, signal: AbortSignal,
  progress: (event: HandoffProgress) => void): Promise<HandoffResult> {
  signal.throwIfAborted();
  const api = window.openChatCutDesktop?.resolveHandoff;
  if (!api) throw new Error(t('请使用 Windows 桌面版导出达芬奇原生动画'));
  const id = crypto.randomUUID();
  const cancel = () => { void api.cancel(id).catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await api.run(id, request, progress);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
