import { resolveFrameRate } from '../../shared/ograf';
import { useT } from '../i18n/locale';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { TimelineState } from '../editor/types';
import type { HandoffCheck, ResolveConnection } from '../../shared/resolve-handoff';
import { handoffRequest, resolveProgress } from './resolveHandoff';
import { Row, Segmented } from './ExportDialogParts';

export type HandoffMode = 'direct' | 'native' | null;
export interface ResolveControls {
  mode: HandoffMode;
  busy: boolean;
  setReady: (ready: boolean) => void;
  setMode: (mode: HandoffMode) => void;
  fallback: boolean;
  setFallback: (enabled: boolean) => void;
  open: boolean;
  setOpen: (enabled: boolean) => void;
}

const connectionText: Record<ResolveConnection, string> = {
  ready: '已连接，可新建工程', unsupported: '版本或 OGrafLoader 不兼容，请使用 ProRes',
  rendering: '达芬奇正在渲染，仅保存交接包', busy: '已有工程打开，仅保存交接包',
  unavailable: '无法确认脚本连接，仅保存交接包。请检查达芬奇的本地脚本权限。',
  offline: '未连接，选择打开时将尝试启动达芬奇', missing: '未检测到达芬奇或脚本组件，仅保存交接包',
};

export function ResolveOptions({ state, includeHidden, controls, includeMg, onIncludeMg }: {
  state: TimelineState;
  includeHidden: boolean;
  controls: ResolveControls;
  includeMg: boolean;
  onIncludeMg: (include: boolean) => void;
}) {
  const t = useT();
  const [importing, setImporting] = useState(false);
  const [delivering, setDelivering] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [importDetail, setImportDetail] = useState('');
  const importJob = useRef<string | null>(null);
  const cancelRequested = useRef(false);
  const [message, setMessage] = useState('');
  const [revision, refresh] = useState(0);
  const { mode, fallback, open, setOpen, setReady, busy } = controls;
  const direct = mode === 'direct';
  const desktop = window.openChatCutDesktop?.resolveHandoff;
  const query = useMemo(() => mode && desktop && !importing && !busy ? {
    revision, request: handoffRequest(state, '', '', includeHidden, { fallback, direct: mode === 'direct', openInResolve: false }),
  } : null, [mode, desktop, revision, state, includeHidden, fallback, importing, busy]);
  const [response, setResponse] = useState<{ query: typeof query; info?: HandoffCheck; error?: string }>();
  const pending = !!query && response?.query !== query;
  const check = query && !pending ? response?.info : undefined;
  const error = query && !pending ? response?.error : undefined;
  useEffect(() => {
    if (!desktop || !query) return;
    let ignore = false;
    const id = crypto.randomUUID();
    let started = false;
    setReady(false);
    const timer = setTimeout(() => {
      started = true;
      void desktop.check(query.request, id)
        .then(info => {
          if (ignore) return;
          setResponse({ query, info });
          setReady(info.issues.length === 0);
        })
        .catch(reason => { if (!ignore) setResponse({ query, error: String(reason) }); });
    }, 350);
    return () => {
      ignore = true;
      clearTimeout(timer);
      if (started) void desktop.cancel(id).catch(() => undefined);
      setReady(false);
      setOpen(false);
    };
  }, [query, desktop, setOpen, setReady]);
  useEffect(() => () => {
    if (importJob.current) {
      const id = importJob.current;
      importJob.current = null;
      void desktop?.cancel(id).catch(() => undefined);
    }
  }, [desktop]);

  const runPackageAction = async (delivery = false) => {
    if (!desktop || importJob.current || busy || (delivery && !desktop.deliver)) return;
    const id = crypto.randomUUID();
    importJob.current = id;
    cancelRequested.current = false;
    setReady(false);
    setOpen(false);
    setDelivering(delivery);
    setImporting(true);
    setCancelling(false);
    setImportDetail('');
    setMessage('');
    try {
      if (delivery && desktop.deliver) {
        setImportDetail(t('请选择交接包、达芬奇底片和输出目录'));
        const result = await desktop.deliver(id, update => {
          if (importJob.current !== id || cancelRequested.current) return;
          setImportDetail(update.phase === 'verify' ? t('正在封装并校验成片…')
            : t('正在合成原生动画') + ' · ' + update.done + '/' + update.total);
        });
        if (importJob.current === id) setMessage(result
          ? t('成片已校验，请复核动画画面') + ' · ' + result.filename : t('已取消合成'));
        return;
      }
      const startedAt = Date.now();
      const result = await desktop.importPackage(id, update => {
        if (importJob.current !== id || cancelRequested.current) return;
        setImportDetail(resolveProgress({ phase: 'rendering', percent: 70, startedAt }, update).detail ?? '');
      });
      if (importJob.current !== id) return;
      if (result) {
        const title = result.reviewRetimes
          ? t('已导入 {project}，变速待核对', { project: result.project })
          : t('已装配 {project}', { project: result.project });
        setMessage(result.drt ? title : t('{title}，未生成 DRT', { title }));
      }
      else if (cancelRequested.current) setMessage(t('已取消装配'));
    } catch (reason) {
      if (importJob.current === id) {
        const detail = reason instanceof Error ? reason.message : '';
        setMessage(cancelRequested.current
          ? [delivery ? t('已取消合成') : t('已取消装配'), detail].filter(Boolean).join(' · ')
          : detail || (delivery ? t('未完成合成') : t('未完成装配')));
      }
    } finally {
      if (importJob.current === id) {
        importJob.current = null;
        setDelivering(false);
        setImporting(false);
        setCancelling(false);
        refresh(n => n + 1);
      }
    }
  };
  const cancelImport = () => {
    if (!desktop || !importJob.current || cancelRequested.current) return;
    const id = importJob.current;
    cancelRequested.current = true;
    setCancelling(true);
    void desktop.cancel(id).catch(() => {
      if (importJob.current !== id) return;
      cancelRequested.current = false;
      setCancelling(false);
      setMessage(t('取消装配请求失败'));
    });
  };
  const supportedRate = !!resolveFrameRate(state.fps);
  const canOpen = supportedRate && !importing && check && !check.issues.length && ['ready', 'offline'].includes(check.connection);
  return <>
    <Row label={t('动态图层')}>
      <Segmented options={[
        { value: 'direct', label: '达芬奇直出' },
        { value: 'native', label: '原生动画（实验）' },
        { value: 'prores', label: 'ProRes 兼容' },
        { value: 'none', label: '仅时间线' },
      ] as const} value={mode ?? (includeMg ? 'prores' : 'none')}
        onChange={value => {
          if (importing || busy) return;
          controls.setMode(value === 'native' || value === 'direct' ? value : null);
          onIncludeMg(value !== 'none');
          setOpen(false);
        }} />
    </Row>
    {mode ? <>
      <p className="cc-export-footnote">{t(direct
        ? '交接时先生成透明动画，需额外时间和磁盘空间。可在达芬奇逐段裁剪、移动，直接导出整片。请保留交接目录和原片。'
        : '长片使用 OGraf 时可能出现 GPU 208 或动画漏显。需要在达芬奇精剪后交付时，建议选择「达芬奇直出」。')}</p>
      <label className="cc-export-toggle">
        <span><strong>{t(direct ? '不兼容的动画允许逐段渲染' : '不兼容片段转为 ProRes 4444')}</strong>
          <small>{t(direct ? '同一设计优先共用透明素材，含片段特效的动画需单独处理。' : '仅预渲染需要回退的动画，耗时及空间随长度增加。')}</small></span>
        <input type="checkbox" checked={fallback} disabled={busy || importing} onChange={event => controls.setFallback(event.target.checked)} />
      </label>
      <label className="cc-export-toggle">
        <span><strong>{t('导出后在达芬奇中新建工程')}</strong><small>{t('需要 Studio 21 和本地脚本权限。已有工程打开时不会切换。')}</small></span>
        <input type="checkbox" checked={open} disabled={busy || !canOpen} onChange={event => setOpen(event.target.checked)} />
      </label>
      <button type="button" className="cc-export-cancel" disabled={pending || importing || busy}
        onClick={() => refresh(n => n + 1)}>{t('重新检查')}</button>
      {importing ? <button type="button" className="cc-export-cancel" disabled={cancelling} onClick={cancelImport}>
        {delivering ? t(cancelling ? '正在取消合成…' : '取消合成') : t(cancelling ? '正在取消装配…' : '取消装配')}
      </button> : <button type="button" className="cc-export-cancel" disabled={busy} onClick={() => void runPackageAction()}>
        {t('打开以前生成的交接包')}
      </button>}
      {!direct && !importing && desktop?.deliver && <button type="button" className="cc-export-cancel"
        disabled={busy} onClick={() => void runPackageAction(true)}>{t('合成达芬奇底片')}</button>}
      <div className="cc-export-footnote" role="status">
        {message && <div>{message}</div>}
        {importing ? cancelling ? (delivering ? t('正在取消合成…') : t('正在取消装配…')) : importDetail || t('正在装配…')
          : pending ? t('正在检查素材和动画兼容性…') : error || (check && <>
          <div>{supportedRate ? t(connectionText[check.connection]) : t('此帧率不支持自动装配，仅保存交接包。')}</div>
          <div>{t('{sources} 份素材 · {designs} 个动画设计 · {fallback} 段需回退', {
            sources: check.sources, designs: check.designs, fallback: check.fallback,
          })}</div>
          {check.issues.slice(0, 5).map((reason, i) => <div key={i}>{reason}</div>)}
          {check.warnings?.map(warning => <div key={warning}>{t(warning)}</div>)}
          {check.issues.length > 5 && <div>{t('共 {n} 个问题，请先处理以上项目。', { n: check.issues.length })}</div>}
        </>)}
        {!direct && <div>{t('保留原片引用。请保留交接目录，直接导入 XML 只会看到动画占位视频。')}</div>}
      </div>
    </> : <p className="cc-export-footnote">{t(includeMg ? '逐段生成透明 MOV，需要额外时间和空间。' : '动画仅保留占位。')}</p>}
  </>;
}
