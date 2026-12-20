import type { ModelPackCatalogEntry } from '../../../shared/model-packs/catalog';
import { useT } from '../../i18n/locale';

export function ModelDownloadProgress({ pack, stale }: { pack: ModelPackCatalogEntry; stale?: boolean }) {
  const t = useT();
  const total = pack.task?.bytesTotal || pack.sizeBytes;
  const done = pack.task?.bytesDone ?? 0;
  const verifying = total > 0 && done >= total;
  const label = stale ? t('上次下载进度') : verifying ? t('下载完成，正在校验并安装…') : t('正在下载模型');
  return <div role="status" style={{ display: 'grid', gap: 6, fontVariantNumeric: 'tabular-nums' }}>
    <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 4 }}>
      <strong>{label}</strong>
      {(!verifying || stale) && total > 0 && <span>{(done / 1e6).toFixed(1)} / {(total / 1e6).toFixed(1)} MB · {Math.floor(done * 100 / total)}%</span>}
    </div>
    <progress aria-label={label} style={{ width: '100%', height: 6, accentColor: 'var(--cc-accent)' }}
      max={total || 1} value={(verifying && !stale) || !total ? undefined : done} />
  </div>;
}
