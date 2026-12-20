import { useActiveSemanticScope, useIndexRevision } from './semanticSelection';
import { SegmentResults, ScopeControls } from './SegmentResults';
import { SemanticSettings } from './SemanticSettings';
import { ModelDownloadProgress } from './ModelDownloadProgress';
import type { SearchScope, SearchFilters } from './segmentQuery';
import {
  useEffect, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../../components/icons';
import type { MediaAsset } from '../../editor/types';
import { useT } from '../../i18n/locale';
import { isSemanticMedia } from './mediaFrames';
import { resolveSemanticPanelRect } from './semanticPanelPosition';
import { MAX_SEMANTIC_QUERY_LENGTH, type SemanticMatch } from './types';
import { useSemanticSearch } from './useSemanticSearch';
import './semantic-search.css';

interface SemanticSearchControlsProps {
  scope: SearchScope;
  scopeId: string;
  assets: MediaAsset[];
  onResultsChange: (matches: SemanticMatch[] | null) => void;
  openRequest?: number;
}

export function SemanticSearchControls(props: SemanticSearchControlsProps) {
  const scopeId = useActiveSemanticScope(props.scopeId);
  const revision = useIndexRevision();
  return <ScopedSearch key={props.scopeId + ':' + revision} {...props} scopeId={scopeId} />;
}

function ScopedSearch({ scope, scopeId, assets, onResultsChange, openRequest = 0 }: SemanticSearchControlsProps) {
  const t = useT();
  const [filters, setFilters] = useState<SearchFilters>({});
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [searchedQuery, setSearchedQuery] = useState('');
  const anchorRef = useRef<HTMLDivElement>(null);
  const semantic = useSemanticSearch(scopeId, assets, scope.fps);
  const { search } = semantic;
  const { matches, spoken } = semantic.state;
  const selection = filters.range === 'selected' ? scope.selected : undefined;
  const folder = filters.range === 'tree' || filters.range === 'folder' ? scope.currentFolderId : undefined;
  const used = filters.unused ? [...scope.usedAssetIds].sort().join(',') : '';
  useEffect(() => {
    setSearchedQuery('');
    void search('');
  }, [search, folder, selection, used, scope.type, scope.favoritesOnly, scope.fps]);
  const visualAssets = useMemo(() => assets.filter(isSemanticMedia), [assets]);
  const names = useMemo(() => new Map(assets.map((asset) => [asset.id, asset.name])), [assets]);
  useEffect(() => {
    onResultsChange(searchedQuery ? [...matches, ...spoken.map(hit => ({
      assetId: hit.assetId, sampleTime: hit.sourceStartMs / 1000, sourceRevision: hit.sourceRevision, score: hit.score,
    }))] : null);
  }, [onResultsChange, searchedQuery, matches, spoken]);
  useEffect(() => {
    if (openRequest > 0) setOpen(true);
  }, [openRequest]);
  return <div ref={anchorRef} className="cc-semantic-anchor">
    <button type="button" className={`cc-media-icon cc-semantic-trigger cc-tip${open || searchedQuery ? ' active' : ''}`}
      aria-label={t('语义搜索')} data-tip={t('本地语义搜索')} aria-haspopup="dialog" aria-expanded={open}
      onClick={() => setOpen((value) => !value)}>
      <Icon name="sparkles" size={17} />
    </button>
    {open && <SemanticPanelPortal anchorRef={anchorRef} scope={scope} filters={filters} setFilters={setFilters}
      searched={!!searchedQuery} outdated={semantic.outdated} allAssets={assets} assets={visualAssets} names={names} query={query} setQuery={setQuery}
      setSearchedQuery={setSearchedQuery} semantic={semantic} onClose={() => setOpen(false)} t={t} />}
  </div>;
}

type SemanticApi = ReturnType<typeof useSemanticSearch>;
type Translate = ReturnType<typeof useT>;

interface SemanticPanelProps {
  scope: SearchScope;
  allAssets: MediaAsset[];
  filters: SearchFilters;
  setFilters: (filters: SearchFilters) => void;
  searched: boolean;
  outdated: boolean | string;
  assets: MediaAsset[];
  names: Map<string, string>;
  query: string;
  setQuery: (value: string) => void;
  setSearchedQuery: (value: string) => void;
  semantic: SemanticApi;
  onClose: () => void;
  t: Translate;
}

function SemanticPanelPortal(props: SemanticPanelProps & { anchorRef: RefObject<HTMLDivElement | null> }) {
  const { anchorRef, onClose } = props;
  const panelRef = useRef<HTMLElement>(null);
  const position = useSemanticPanelPosition(anchorRef, panelRef);
  useEffect(() => {
    panelRef.current?.querySelector<HTMLInputElement>('.cc-semantic-query input')?.focus();
  }, []);
  useEffect(() => {
    const closeOnOutsidePress = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!panelRef.current?.contains(target) && !anchorRef.current?.contains(target)) onClose();
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { onClose(); anchorRef.current?.querySelector('button')?.focus(); }
    };
    document.addEventListener('pointerdown', closeOnOutsidePress);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePress);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [anchorRef, onClose]);
  return createPortal(<SemanticPanel {...props} panelRef={panelRef} style={position} />, document.body);
}

function useSemanticPanelPosition(
  anchorRef: RefObject<HTMLDivElement | null>,
  panelRef: RefObject<HTMLElement | null>,
): CSSProperties {
  const [position, setPosition] = useState<CSSProperties>({ visibility: 'hidden' });
  useLayoutEffect(() => {
    const update = () => {
      const anchor = anchorRef.current;
      const panel = panelRef.current;
      if (!anchor || !panel) return;
      const anchorRect = anchor.getBoundingClientRect();
      const bounds = anchor.closest('.cc-library-panel')?.getBoundingClientRect()
        ?? document.documentElement.getBoundingClientRect();
      setPosition(resolveSemanticPanelRect(
        anchorRect, bounds, { width: window.innerWidth, height: window.innerHeight }, panel.offsetHeight,
      ));
    };
    update();
    const observer = new ResizeObserver(update);
    if (panelRef.current) observer.observe(panelRef.current);
    window.addEventListener('resize', update);
    const onScroll = (event: Event) => {
      if (!panelRef.current?.contains(event.target as Node)) update();
    };
    window.addEventListener('scroll', onScroll, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [anchorRef, panelRef]);
  return position;
}

function SemanticPanel(props: SemanticPanelProps & {
  panelRef: RefObject<HTMLElement | null>;
  style: CSSProperties;
}) {
  const { semantic, t } = props;
  const offline = semantic.state.status === 'idle' || semantic.state.status === 'error';
  const { state } = semantic;
  const hasVisuals = !offline && state.indexedAssets > 0 && props.assets.length > 0;
  const mode = offline ? 'spoken' : !hasVisuals && props.filters.mode === 'visual' ? 'mixed' : props.filters.mode ?? 'mixed';
  const runSearch = () => {
    const next = props.query.trim();
    props.setSearchedQuery(next);
    void semantic.search(next, props.scope, { ...props.filters, mode });
  };
  const clearSearch = () => {
    props.setQuery('');
    props.setSearchedQuery('');
    void semantic.search('');
  };
  const rebuild = async () => {
    clearSearch();
    await semantic.index(true);
  };
  const disable = () => {
    props.setQuery('');
    props.setSearchedQuery('');
    semantic.cancel();
  };
  const [settings, setSettings] = useState(false);
  const busy = state.status === 'loading' || state.status === 'indexing' || state.status === 'searching';
  const back = () => setSettings(false);
  const change = (filters: SearchFilters) => {
    props.setFilters(filters);
    props.setSearchedQuery('');
    void semantic.search('');
  };
  const spoken = mode === 'spoken';
  const noResults = props.searched && !busy && !state.matches.length && !state.spoken.length && !state.textHits.length;
  return <section ref={props.panelRef} style={props.style} className="cc-semantic-panel" role="dialog" aria-label={t('本地语义搜索')}>
    <header>
      <Icon name={settings ? 'sliders' : 'sparkles'} size={16} />
      <strong>{settings ? t('搜索设置') : t('本地语义搜索')}</strong>
      {!settings && <button type="button" disabled={busy} onClick={() => setSettings(true)}>
        <Icon name="sliders" size={14} />{t('搜索设置')}
      </button>}
      <button type="button" aria-label={t('关闭')} onClick={props.onClose}><Icon name="x" size={15} /></button>
    </header>
    {settings ? <SemanticSettings key={String(semantic.large)} large={semantic.large} assets={props.assets}
      fps={props.scope.fps} browserCpu={semantic.browserCpu} back={back}
      saved={() => { back(); props.setSearchedQuery(''); void semantic.search(''); }} />
      : <div className="cc-semantic-body">
        {offline ? <ModelStatus semantic={semantic} t={t} />
          : state.status === 'loading' ? <div className="cc-semantic-status">
            <div role="status" className="cc-semantic-line">
              <strong>{t('正在加载本地模型…')}</strong>
              {state.modelProgress != null && <span>{state.modelProgress}%</span>}
            </div>
            <progress aria-label={t('正在加载本地模型…')} max={100} value={state.modelProgress} />
            <button type="button" onClick={semantic.cancel}>{t('取消加载')}</button>
          </div> : <IndexStatus {...props} rebuild={rebuild} disable={disable} />}
        {state.status !== 'loading' && state.status !== 'indexing' && <>
          {offline ? <strong>{t('搜索已有转写')}</strong> :
            <div className="cc-semantic-options" role="group" aria-label={t('搜索内容')}>
              {([['mixed', hasVisuals ? t('画面与文本') : t('已有文本')], ['visual', t('仅画面')], ['spoken', t('仅转写')]] as const)
                .map(([value, name]) => <button type="button" key={value} disabled={busy || (value === 'visual' && !hasVisuals)}
                  aria-pressed={mode === value}
                  onClick={() => { if (mode !== value) change({ ...props.filters, mode: value }); }}>{name}</button>)}
            </div>}
          <form className="cc-semantic-query" onSubmit={event => { event.preventDefault(); if (!busy) runSearch(); }}>
            <Icon name="search" size={15} />
            <input value={props.query} maxLength={MAX_SEMANTIC_QUERY_LENGTH} aria-label={t('搜索关键词')}
              onChange={event => {
                const value = event.target.value;
                if (!value.trim()) clearSearch();
                else props.setQuery(value);
              }}
              placeholder={spoken ? t('输入台词关键词，无需画面模型') : hasVisuals ? t('例如：海边日落、城市夜景') : t('输入文本关键词')} readOnly={busy} />
            {props.query && <button type="button" aria-label={t('清空搜索')} onClick={clearSearch}><Icon name="x" size={14} /></button>}
            <button type="submit" className="primary" disabled={busy || !props.query.trim()}>
              {busy ? t('搜索中…') : t('搜索')}
            </button>
          </form>
          <ScopeControls spokenOnly={spoken || !hasVisuals} scope={props.scope} filters={props.filters} disabled={busy} change={change} />
          {!offline && state.error && <div role="alert">{t('画面检索失败，可继续搜索转写。')}</div>}
          {noResults && (!state.error || offline) && <p role="status">{spoken
            ? t('没有匹配的台词。请确认素材已有转写，或换个关键词。')
            : !hasVisuals ? t('没有匹配的文本。分析素材后还可以搜索画面。') : t('未找到匹配片段，请检查索引和筛选条件。')}</p>}
          {props.searched && state.partial && <small>{t('未能读取全部索引，结果可能不完整。')}</small>}
          <SegmentResults assets={props.allAssets} state={state} />
          <TextResults state={state} names={props.names} t={t} />
          <DuplicateResults state={state} names={props.names} t={t} />
        </>}
      </div>}
  </section>;
}

interface ViewProps {
  state: SemanticApi['state'];
  t: Translate;
}

function ModelStatus({ semantic, t }: { semantic: SemanticApi; t: Translate }) {
  const { pack, packAction, catalogError, packError, state } = semantic;
  const name = semantic.large ? t('高清模型') : t('标准模型');
  const installed = pack?.status === 'installed';
  const failed = pack?.status === 'error';
  const error = catalogError || packError || pack?.error || (installed && state.error);
  return <section className="cc-semantic-status">
    {catalogError ? <>
      <strong>{t('无法读取模型状态')}</strong>
      {pack?.status === 'downloading' && <ModelDownloadProgress pack={pack} stale />}
      <div className="cc-semantic-line">
        <button type="button" disabled={!!packAction} onClick={semantic.refreshCatalog}>{t('重新检查')}</button>
        {pack?.status === 'downloading' && <button type="button" disabled={!!packAction}
          onClick={() => void semantic.changeDownload('cancel')}>{t('取消下载')}</button>}
      </div>
    </> : packAction || !pack ? <>
      <strong role="status">{packAction === 'install' ? t('正在连接下载服务…') : packAction === 'cancel'
        ? t('正在取消下载…') : t('正在检查画面模型…')}</strong>
      <progress aria-label={t('模型状态')} />
    </> : pack.status === 'downloading' ? <>
      <ModelDownloadProgress pack={pack} />
      <div className="cc-semantic-line">
        <small>{t('可关闭搜索面板，下载会继续。')}</small>
        <button type="button" onClick={() => void semantic.changeDownload('cancel')}>{t('取消下载')}</button>
      </div>
    </> : <>
      <div className="cc-semantic-line">
        <strong>{t('按画面内容搜索素材')}</strong>
        <span className="cc-semantic-badge">{failed ? t('模型安装失败') : installed
          ? state.error ? t('画面搜索出错') : t('已安装，未启用') : t('模型未安装')}</span>
      </div>
      <p>{installed ? t('启用后可搜索已分析的画面，无需重新下载。')
        : t('先下载模型，再分析工程里的视频和图片。素材不会上传。')}</p>
      <div className="cc-semantic-line">
        <small>{name} · {semantic.large ? 'Large 336' : 'Base 224'}{!installed && ' · ' + (pack.sizeBytes / 1e6).toFixed(1) + ' MB'}</small>
        <button type="button" className="primary" onClick={() => installed ? void semantic.enable() : void semantic.changeDownload('install')}>
          <Icon name={installed ? 'sparkles' : 'download'} size={14} />
          {installed ? state.error ? t('重新启用') : t('启用画面搜索') : failed ? t('重新下载') : t('下载并启用')}
        </button>
      </div>
    </>}
    {error && <div role="alert">{packError && t('操作失败，请重试。')}
      <details><summary>{t('查看错误详情')}</summary>{error}</details>
    </div>}
  </section>;
}

function IndexStatus({ assets, semantic, outdated, t, rebuild, disable, setSearchedQuery }: SemanticPanelProps & {
  rebuild: () => void; disable: () => void;
}) {
  const { state } = semantic;
  const done = Math.min(state.indexedAssets, assets.length);
  const retry = !!state.retryCount || !!state.syncCount;
  const busy = state.status === 'searching';
  const name = semantic.large ? 'Large 336' : 'Base 224';
  if (state.status === 'indexing') {
    const processed = state.indexedAssets + state.skippedAssets;
    const label = state.checkingDuplicates ? t('正在检查重复素材…') : t('正在分析画面…');
    return <section className="cc-semantic-status">
      <div role="status" className="cc-semantic-line">
        <strong>{label}</strong>
        {state.totalAssets > 0 && <span>{t('已处理 {done} / {total}', { done: processed, total: state.totalAssets })}</span>}
      </div>
      <progress aria-label={label} max={state.totalAssets || 1} value={state.totalAssets ? processed : undefined} />
      {state.detail && <IndexDetail detail={state.detail} t={t} />}
      <div className="cc-semantic-line">
        <small>{t('关闭面板后任务会继续。')}</small>
        <button type="button" onClick={disable}>{t('停止并停用模型')}</button>
      </div>
    </section>;
  }
  const ready = done > 0;
  const canSupplement = assets.length > 0 && (done < assets.length || retry) && outdated !== 'mixed';
  const supplement = () => {
    setSearchedQuery('');
    void semantic.search('');
    void semantic.index();
  };
  return <section className="cc-semantic-status">
    <div className="cc-semantic-line" role="status">
      <strong>{ready && <Icon name="check" size={14} />}{ready ? t('已分析 {done} / {total} 个素材', { done, total: assets.length })
        : assets.length ? t('模型已启用，待分析素材') : t('请先导入视频或图片')}</strong>
      {!!assets.length && !!outdated &&
        <button type="button" className="primary" disabled={busy} onClick={rebuild}>{t('重新分析全部素材')}</button>}
      {canSupplement && !outdated &&
        <button type="button" className={ready ? '' : 'primary'} disabled={busy} onClick={supplement}>
          {retry ? t('补充分析并重试') : ready ? t('分析新素材') : t('开始分析（{n}）', { n: assets.length })}
        </button>}
    </div>
    {!ready && !outdated && !!assets.length && <small>{t('分析完成后，可以用场景、人物或动作描述查找画面。')}</small>}
    {outdated && <small>{outdated === 'mixed' ? t('分析设置不一致，请重新分析全部素材。')
      : t('分析设置已更改。重新分析可应用新设置，补建会沿用原设置。')}</small>}
    {state.skippedAssets > 0 && <small>{t('有 {n} 个素材无法解码，已跳过', { n: state.skippedAssets })}</small>}
    {state.rebuildError && <div role="alert">{state.rebuildError}</div>}
    <details open={!!outdated || retry || !!state.rebuildError || (ready && !!state.cachePartial)}>
      <summary>{t('管理画面分析')} · {name}{semantic.backend && ' · ' + semantic.backend}</summary>
      {!!state.fallbackCount && <small>{t('均匀采样 {n} 条，其中检测失败 {retry} 条可重试，其余源不支持镜头检测。', {
        n: state.fallbackCount, retry: state.retryCount ?? 0,
      })}</small>}
      {(state.cachePartial || !!state.syncCount) && <small>{t('部分索引仅在本地可用或未同步。')}</small>}
      <div className="cc-semantic-actions">
        {ready && !outdated && <button type="button" disabled={busy} onClick={rebuild}>{t('重新分析全部素材')}</button>}
        {canSupplement && !!outdated && <button type="button" disabled={busy} onClick={supplement}>{t('按原设置补建并重试')}</button>}
        {state.indexedAssets > 250 && <button type="button" disabled={busy} onClick={() => void semantic.checkDuplicates()}>{t('检查重复素材')}</button>}
        <button type="button" disabled={busy} onClick={disable}>{t('停用本地模型')}</button>
      </div>
    </details>
  </section>;
}

function IndexDetail({ detail, t }: { detail: NonNullable<SemanticApi['state']['detail']>; t: Translate }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const labels = {
    opening: t('读取素材'), scanning: t('检测镜头'), sampling: t('抽取画面'),
    embedding: t('计算特征'), saving: t('写入索引'), refreshing: t('更新索引统计'),
  };
  return <section className="cc-index-detail">
    {detail.name && <span title={detail.name}>{detail.name}</span>}
    <span>{labels[detail.stage]} {detail.total ? detail.stage === 'scanning'
      ? String(detail.done) + '%' : detail.done + ' / ' + detail.total : ''}
      {' · '}{Math.max(0, Math.floor((now - detail.started) / 1000))} s</span>
    <progress aria-label={labels[detail.stage]} max={detail.total || 1} value={detail.total ? detail.done : undefined} />
  </section>;
}

function describeTextHit(ref: string): string {
  const separator = ref.lastIndexOf(':');
  if (separator <= 0) return ref;
  const prefix = ref.slice(0, separator);
  const tail = ref.slice(separator + 1);
  if (prefix.startsWith('chat:')) return `聊天第 ${Number(tail) + 1} 条`;
  if (tail === 'captions') return '字幕';
  if (tail === 'transcript') return '转写';
  return ref;
}

function TextResults({ state, t }: ViewProps & { names: Map<string, string> }) {
  if (state.textHits.length === 0) return null;
  return <div className="cc-semantic-results">
    <strong>{t('相关文本 {n} 处', { n: state.textHits.length })}</strong>
    {state.textHits.map((hit) => <span key={`${hit.kind}:${hit.ref}`}>
      <b>{describeTextHit(hit.ref)}</b>
      <em>{hit.kind}</em>
    </span>)}
  </div>;
}

function DuplicateResults({ state, names, t }: ViewProps & { names: Map<string, string> }) {
  if (state.duplicates.length === 0) return null;
  return <div className="cc-semantic-results">
    <strong>{t('疑似重复素材')}</strong>
    {state.duplicates.slice(0, 3).map((match) => <span key={`${match.leftAssetId}:${match.rightAssetId}`}>
      <b>{names.get(match.leftAssetId)} ↔ {names.get(match.rightAssetId)}</b>
      <em>{Math.round(match.score * 100)}%</em>
    </span>)}
  </div>;
}
