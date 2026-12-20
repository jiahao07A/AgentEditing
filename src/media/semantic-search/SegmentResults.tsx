import { useT } from '../../i18n/locale';
import { useEffect, useRef, useState } from 'react';
import type { MediaAsset } from '../../editor/types';
import type { SearchFilters, SearchScope } from './segmentQuery';
import type { SemanticSearchState } from './useSemanticSearch';

export function ScopeControls({ scope, filters, spokenOnly, disabled, change }: {
  spokenOnly?: boolean; scope: SearchScope; filters: SearchFilters; disabled: boolean; change: (next: SearchFilters) => void;
}) {
  const t = useT();
  const ranges = {
    project: t('全工程'), folder: t('当前目录'), tree: t('含子目录'),
    selected: t('已选素材') + ' (' + (scope.selected?.size ?? 0) + ')',
  };
  const orientations: Record<string, string> = {
    all: t('全部画幅'), wide: t('横屏'), tall: t('竖屏'), square: t('方形'),
  };
  const types: Record<string, string> = { video: t('视频'), image: t('图片'), audio: t('音频') };
  const summary = [
    t('筛选范围'), ranges[filters.range ?? 'project'],
    scope.type && scope.type !== 'all' && (types[scope.type] ?? scope.type),
    scope.favoritesOnly && t('仅收藏'),
    filters.orientation && filters.orientation !== 'all' && orientations[filters.orientation],
    filters.unused && t('仅未用于时间线'),
    !spokenOnly && filters.minSeconds && '≥ ' + filters.minSeconds + ' ' + t('秒'),
  ].filter(Boolean).join(' · ');
  return <details className="cc-semantic-filter">
    <summary>{summary}</summary>
    <fieldset disabled={disabled} className="cc-segment-filters">
      <select aria-label={t('素材范围')} value={filters.range ?? 'project'}
        onChange={e => change({ ...filters, range: e.target.value as SearchFilters['range'] })}>
        {Object.entries(ranges).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
      <select aria-label={t('画幅')} value={filters.orientation ?? 'all'}
        onChange={e => change({ ...filters, orientation: e.target.value })}>
        {Object.entries(orientations).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
      <label><input type="checkbox" checked={!!filters.unused}
        onChange={e => change({ ...filters, unused: e.target.checked })} />{t('仅未用于时间线')}</label>
      {!spokenOnly && <label>{t('画面至少')} <input type="number" min={0} step={0.1}
        value={filters.minSeconds ?? 0} onChange={e => change({ ...filters, minSeconds: Math.max(0, Number(e.target.value)) })} /> {t('秒')}</label>}
      <button type="button" onClick={() => change({ mode: filters.mode })}>{t('重置范围')}</button>
      <small>{t('沿用素材栏类型和收藏筛选')}</small>
    </fieldset>
  </details>;
}

interface Clip {
  asset: MediaAsset;
  start: number;
  end: number;
  sample: number;
  info: string;
}

function Thumbnail({ asset, sample }: Clip) {
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, show] = useState(false);
  useEffect(() => {
    const observer = new IntersectionObserver(entries => show(!!entries[0]?.isIntersecting));
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, []);
  return <span ref={ref}>{visible && (asset.kind === 'video'
    ? <video muted preload="auto" src={asset.src} onLoadedMetadata={e => { e.currentTarget.currentTime = sample; }} />
    : asset.kind === 'audio' ? '♪' : <img src={asset.src} alt="" />)}</span>;
}

function ClipRow({ clip, active, select }: { clip: Clip; active: boolean; select: () => void }) {
  const { asset, start, end, sample, info } = clip;
  const player = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = player.current;
    if (!active || !video) return;
    let frame = 0;
    const tick = () => {
      if (!video.paused && video.currentTime >= end) {
        video.pause();
        video.currentTime = end;
      }
      frame = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(frame);
  }, [active, end]);
  return <div className="cc-segment-row">
    <button type="button" onClick={select} aria-expanded={active}>
      <Thumbnail {...clip} />
      <div><b>{asset.name}</b> · {sample.toFixed(2)}s<br />
        {start.toFixed(2)}–{end.toFixed(2)}s · {(end - start).toFixed(2)}s<br />{info}</div>
    </button>
    {active && (asset.kind === 'video' || asset.kind === 'audio'
      ? <video ref={player} controls autoPlay playsInline src={asset.src}
          onLoadedMetadata={e => { e.currentTarget.currentTime = start; }}
          onPlay={e => { const el = e.currentTarget; if (el.currentTime >= end || el.currentTime < start) el.currentTime = start; }}
          onSeeked={e => { const el = e.currentTarget; if (el.currentTime < start - 0.01) el.currentTime = start; }} />
      : <img src={asset.src} alt={asset.name} />)}
  </div>;
}

export function SegmentResults({ assets, state }: { assets: MediaAsset[]; state: SemanticSearchState }) {
  const t = useT();
  const [current, setCurrent] = useState<unknown>(null);
  const byId = new Map(assets.map(a => [a.id, a]));
  const row = (item: object, clip: Clip) => <ClipRow
    key={JSON.stringify([clip.asset.id, clip.asset.src, clip.sample, clip.start, clip.info])}
    clip={clip} active={current === item} select={() => setCurrent(current === item ? null : item)} />;
  return <>
    {!!state.matches.length && <strong>{t('画面片段')} · {state.matches.length}</strong>}
    {state.matches.map(hit => {
      const asset = byId.get(hit.assetId);
      return asset && row(hit, { asset, start: hit.start!, end: hit.end!, sample: hit.sampleTime,
        info: (hit.estimated ? t('估算') + ' · ' : '') + t('相似度') + ' ' + hit.score.toFixed(3) });
    })}
    {!!state.spoken.length && <strong>{t('语音转写')} · {state.spoken.length}</strong>}
    {state.spoken.map(hit => {
      const asset = byId.get(hit.assetId);
      return asset && row(hit, { asset, start: hit.sourceStartMs / 1000, end: hit.sourceEndMs / 1000,
        sample: hit.sourceStartMs / 1000, info: hit.text });
    })}
  </>;
}
