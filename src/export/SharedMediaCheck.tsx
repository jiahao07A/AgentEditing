import { useT } from '../i18n/locale';
import { useEffect, useState } from 'react';
import type { ProjectDoc } from '../editor/types';
import { effectiveSharedSelection } from '../editor/mediaAssetUsage';
import { resolveTimelineItemAsset } from '../editor/mediaAssetIdentity';
import { inspectSources, type Status } from '../media/shared/client';
import { licensed } from '../../shared/shared-bins';

export function SharedMediaCheck({ project }: { project: ProjectDoc }) {
  const t = useT();
  const [status, setStatus] = useState<Status>();
  const [failed, setFailed] = useState(false);
  const clips = project.timelines.flatMap((t) =>
    [...t.items, ...(t.multicamGroups ?? []).flatMap(group => group.angles.map(angle => angle.source))].flatMap((i) => {
      const asset = resolveTimelineItemAsset(i, project.assets);
      const pin = asset && asset.src === i.src ? asset.sharedSource : undefined;
      const s = effectiveSharedSelection(i, asset);
      return i.src && s ? [{ t, i, s, src: i.src, pinned: pin?.stamp }] : [];
    }),
  );
  const sources = JSON.stringify([...new Set(clips.map((c) => c.src))]);
  useEffect(() => {
    if (sources === '[]') return;
    let live = true;
    setStatus(undefined);
    setFailed(false);
    void inspectSources(JSON.parse(sources))
      .then((result) => {
        if (live) setStatus(result);
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [sources]);
  if (!clips.length) return null;
  const rows = clips.map(({ t: timeline, i, s, src, pinned }, index) => {
    const online = failed
      ? '无法核对'
      : !status
        ? '检查中'
        : !status[src]
          ? '离线'
          : pinned && pinned !== status[src]?.stamp
            ? '原片标识已变化'
            : '在线';
    const start = i.srcInFrame ?? 0;
    return {
      key: timeline.id + i.id + ':' + index,
      name: s.name,
      online,
      license: licensed(s),
      detail: timeline.name + ' · ' + t('时间线 [{from}, {to}) 帧 · 源 {start}–{end} 秒', {
        from: i.startFrame, to: i.startFrame + i.durationInFrames,
        start: (start / timeline.fps).toFixed(2),
        end: ((start + i.durationInFrames * (i.playbackRate ?? 1)) / timeline.fps).toFixed(2),
      }),
      source: [
        s.origin || t('来源未填'),
        s.author,
        s.license || t('许可未填'),
        s.checked,
        s.portable ? t('可随工程分发') : t('原片不可随工程分发'),
      ]
        .filter(Boolean)
        .join(' · '),
    };
  });
  const warnings = rows.filter((r) => !r.license || (r.online !== '在线' && r.online !== '检查中')).length;
  return (
    <details className="cc-export-progress" style={{ fontSize: 12, lineHeight: 1.65, marginBottom: 12 }}>
      <summary style={{ cursor: 'pointer' }}>
        {t('共享素材交付检查 · {count} 个镜头', { count: rows.length })}
        {warnings ? ' · ' + t('{count} 项待核对', { count: warnings }) : ''}
      </summary>
      {rows.map((row) => (
        <div key={row.key} style={{ paddingBlock: 6, overflowWrap: 'anywhere' }}>
          <strong>
            {row.name} · {t(row.online)}
            {!row.license ? ' · ' + t('许可待核对') : ''}
          </strong>
          <div>{row.detail}</div>
          <div>{row.source}</div>
        </div>
      ))}
    </details>
  );
}
