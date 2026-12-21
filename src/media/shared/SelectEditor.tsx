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
        <strong>{licenseOnly ? '原片使用范围' : '编辑精选'}</strong>
        <button type="button" onClick={cancel}>
          取消
        </button>
        <button className="sb-primary">保存</button>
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
              标记入点
            </button>
            <button type="button" onClick={() => mark('outSec')}>
              标记出点
            </button>
            <small>原片 {duration.toFixed(2)} 秒</small>
          </div>
          <div className="sb-pair">
            {time('inSec', '源入点 / 秒')}
            {time('outSec', '源出点 / 秒')}
            {time('head', '前余量 / 秒')}
            {time('tail', '后余量 / 秒')}
          </div>
        </>
      )}
      {!licenseOnly && text('name', '精选名称')}
      {text('tags', '标签')}
      {text('purpose', '用途')}
      <strong>来源与授权</strong>
      {text('origin', '来源或原页')}
      {text('author', '作者')}
      {text('license', '许可与适用范围')}
      {text('checked', '核对日期')}
      <label>
        <input type="checkbox" checked={s.allowed} onChange={(e) => set({ ...s, allowed: e.target.checked })} />
        许可允许剪辑使用
      </label>
      <label>
        <input type="checkbox" checked={s.portable} onChange={(e) => set({ ...s, portable: e.target.checked })} />
        允许随工程分发原片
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
