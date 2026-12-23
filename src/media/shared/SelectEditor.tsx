import { useT } from '../../i18n/locale';
import { useRef, useState } from 'react';
import type { Select, SharedSource } from '../../../shared/shared-bins';

export function SelectEditor({
  initial,
  licenseOnly,
  source,
  save,
  cancel,
}: {
  initial: Select;
  licenseOnly?: boolean;
  source: SharedSource;
  save: (next: Select) => void;
  cancel: () => void;
}) {
  const t = useT();
  const [s, set] = useState(initial);
  const video = useRef<HTMLVideoElement>(null);
  const duration = source.asset.durationInFrames / source.fps;
  const mark = (key: 'inSec' | 'outSec') => {
    const position = video.current?.currentTime ?? 0;
    set({ ...s, [key]: Math.round(position * source.fps) / source.fps });
  };
  const text = (key: 'name' | 'purpose' | 'tags' | 'origin' | 'author' | 'license' | 'checked', label: string) => (
    <label>
      {label}
      <input
        type={key === 'checked' ? 'date' : 'text'}
        value={s[key]}
        onChange={(e) => set({ ...s, [key]: e.target.value })}
      />
    </label>
  );
  const time = (key: 'inSec' | 'outSec' | 'head' | 'tail', label: string) => (
    <label>
      {label}
      <input
        type="number"
        step="any"
        min={0}
        max={duration}
        value={s[key]}
        onChange={(e) => set({ ...s, [key]: Number(e.target.value) })}
      />
    </label>
  );
  return (
    <form
      className="sb-edit"
      onSubmit={(e) => {
        e.preventDefault();
        save(s);
      }}
    >
      <div className="sb-row">
        <strong>{licenseOnly ? t('原片使用范围') : t('编辑精选')}</strong>
        <button type="button" onClick={cancel}>
          {t('取消')}
        </button>
        <button className="sb-primary">{t('保存')}</button>
      </div>
      {!licenseOnly && source.asset.kind !== 'image' && (
        <>
          <video
            ref={video}
            src={source.asset.src}
            controls
            preload="metadata"
            style={{ height: source.asset.kind === 'audio' ? 48 : 150 }}
          />
          <div className="sb-row">
            <button type="button" onClick={() => mark('inSec')}>
              {t('标记入点')}
            </button>
            <button type="button" onClick={() => mark('outSec')}>
              {t('标记出点')}
            </button>
            <small>{t('原片 {duration} 秒', { duration: duration.toFixed(2) })}</small>
          </div>
          <div className="sb-pair">
            {time('inSec', t('源入点 / 秒'))}
            {time('outSec', t('源出点 / 秒'))}
            {time('head', t('前余量 / 秒'))}
            {time('tail', t('后余量 / 秒'))}
          </div>
        </>
      )}
      {!licenseOnly && text('name', t('精选名称'))}
      {text('tags', t('标签'))}
      {text('purpose', t('用途'))}
      <strong>{t('来源与授权')}</strong>
      {text('origin', t('来源或原页'))}
      {text('author', t('作者'))}
      {text('license', t('许可与适用范围'))}
      {text('checked', t('核对日期'))}
      <label>
        <input type="checkbox" checked={s.allowed} onChange={(e) => set({ ...s, allowed: e.target.checked })} />
        {t('许可允许剪辑使用')}
      </label>
      <label>
        <input type="checkbox" checked={s.portable} onChange={(e) => set({ ...s, portable: e.target.checked })} />
        {t('允许随工程分发原片')}
      </label>
    </form>
  );
}

export function Preview({ source, s }: { source: SharedSource; s: Select }) {
  const src = source.asset.src;
  if (source.asset.kind === 'image') return <img src={src} alt={s.name} />;
  const Tag = source.asset.kind === 'audio' ? 'audio' : 'video';
  return (
    <Tag
      controls
      preload="metadata"
      src={src}
      onLoadedMetadata={(e) => {
        e.currentTarget.currentTime = s.inSec;
      }}
      onPlay={(e) => {
        const p = e.currentTarget;
        if (p.currentTime < s.inSec || p.currentTime >= s.outSec) p.currentTime = s.inSec;
      }}
      onTimeUpdate={(e) => {
        const p = e.currentTarget;
        if (p.currentTime >= s.outSec && !p.paused) p.currentTime = s.inSec;
      }}
      onEnded={(e) => {
        const p = e.currentTarget;
        p.currentTime = s.inSec;
        void p.play().catch(() => {});
      }}
    />
  );
}
