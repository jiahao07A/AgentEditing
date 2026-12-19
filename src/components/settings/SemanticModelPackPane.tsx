import { useEffect, useRef, useState } from 'react';
import { useT } from '../../i18n/locale';
import { theme } from '../../theme';
import {
  cancelModelPackInstall, deleteModelPack, fetchModelPackCatalog, installModelPack,
} from '../../../shared/model-packs/client';
import type { ModelPackCatalogEntry } from '../../../shared/model-packs/catalog';
import { useActiveSemanticScope, useCurrentSemanticProject,
  forgetLargeSelections, invalidateSemanticSession, otherSlot, resetSlot, selectedIndex } from '../../media/semantic-search/semanticSelection';
import { clearSemanticVectors } from '../../media/semantic-search/vectorStore';
import { prepareSemanticModel } from '../../media/semantic-search/prepareSemanticModel';
import { readSamplingConfig, uniformFrameCount } from '../../media/semantic-search/samplingConfig';
import { isSemanticMedia } from '../../media/semantic-search/mediaFrames';

export function SemanticModelPackPane() {
  const t = useT();
  const project = useCurrentSemanticProject();
  const active = useActiveSemanticScope(project?.id ?? '');
  const config = readSamplingConfig();
  const estimate = project?.assets.filter(isSemanticMedia).reduce((sum, asset) => sum +
    (asset.kind === 'video' ? uniformFrameCount(asset.durationInFrames / project.fps, config) : 1), 0);
  const [packs, setPacks] = useState<readonly ModelPackCatalogEntry[]>([]);
  const [revision, reload] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => operation.current?.abort(), [project?.id]);
  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const catalog = await fetchModelPackCatalog();
        if (!alive) return;
        const visual = catalog.filter(p => p.id.startsWith('visual-semantics-'));
        setPacks(visual);
        if (visual.some(p => p.status === 'downloading')) timer = window.setTimeout(poll, 1200);
      } catch (reason) { if (alive) setError(String(reason)); }
    };
    void poll();
    return () => { alive = false; window.clearTimeout(timer); };
  }, [revision]);

  async function run(action: (signal: AbortSignal) => Promise<unknown>) {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setError('');
    try { await action(controller.signal); }
    catch (reason) { if (!controller.signal.aborted) setError(String(reason)); }
    finally {
      operation.current = null;
      setBusy(false);
      setProgress('');
      reload(n => n + 1);
    }
  }

  return <section style={sectionStyle}>
    <strong>{t('画面语义搜索模型包')}</strong>
    {estimate !== undefined && <div style={hintStyle}>{t('全量重建预计采样帧数（未计镜头切分）')} · {estimate}</div>}
    <div style={hintStyle}>{t('模型仅在本机运行。首次切换需建立独立索引，完成前沿用原模型。关闭设置会暂停，下次可继续。')}</div>
    {error && <div role="alert" style={errorStyle}>{error}
      <button style={smallBtn} onClick={() => { setError(''); reload(n => n + 1); }}>{t('重试')}</button>
    </div>}
    {!packs.length && !error && <span>{t('读取中…')}</span>}
    {packs.map(pack => {
      const large = pack.id === 'visual-semantics-large';
      if (large && !window.openChatCutDesktop?.inference) return null;
      const scope = project && selectedIndex(project.id, large);
      const selected = scope === active;
      const downloading = pack.status === 'downloading';
      const ready = pack.status === 'installed';
      return <div key={pack.id} style={{ ...sectionStyle, borderTop: '1px solid ' + theme.border }}>
        <strong>{large ? 'Large 336 Q4 · 768D' : 'Base 224 Q4 · 512D'} {selected && '✓'}</strong>
        <div style={hintStyle}>
          {t('下载大小')} {(pack.sizeBytes / 1e6).toFixed(1)} MB · {t('已占用')} {(pack.installedBytes / 1e6).toFixed(1)} MB
          · {t('建议内存')} {pack.recommendedMemoryBytes / 2 ** 30} GiB
          {large && <div>{t('实验模型，需要桌面原生推理。优先使用 GPU，失败时回退 CPU。权重许可未标明。')}</div>}
        </div>
        {pack.status === 'error' && <div style={errorStyle}>{pack.error}</div>}
        {downloading && <progress max={pack.sizeBytes} value={pack.task?.bytesDone ?? 0} />}
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {!ready && <button style={{ ...smallBtn, ...primaryBtn }} disabled={busy}
            onClick={() => void run(() => downloading ? cancelModelPackInstall(pack.id, {}) : installModelPack(pack.id, {}))}>
            {downloading ? t('取消下载') : t('下载并校验')}
          </button>}
          {ready && project && !selected && <button style={{ ...smallBtn, ...primaryBtn }} disabled={busy}
            onClick={() => void run(signal => prepareSemanticModel(project, large, signal, setProgress))}>
            {t('准备索引并切换')}
          </button>}
          {ready && <button style={smallBtn} disabled={busy} onClick={() => {
            if (window.confirm(t('卸载此模型？已建索引将保留。'))) void run(async () => {
              await deleteModelPack(pack.id, {});
              if (large) forgetLargeSelections();
              if (selected) invalidateSemanticSession();
            });
          }}>{t('卸载模型')}</button>}
          {scope && <button style={smallBtn} disabled={busy} onClick={() => {
            if (window.confirm(t('删除此模型在当前工程的索引？模型和原始素材将保留。')))
              void run(async () => {
                if (selected) invalidateSemanticSession();
                for (const slot of [scope, otherSlot(scope)]) {
                  await clearSemanticVectors(slot);
                  localStorage.removeItem('cc.semanticRebuild.' + slot);
                  localStorage.removeItem('cc.semanticLocal.' + slot);
                  localStorage.removeItem('cc.semanticPolicy.' + slot);
                  localStorage.removeItem('cc.semanticFence.' + slot);
                }
                resetSlot(scope);
              });
          }}>{t('删除工程索引')}</button>}
        </div>
      </div>;
    })}
    {progress && <div role="status">{progress} <button style={smallBtn} onClick={() => operation.current?.abort()}>{t('取消')}</button></div>}
  </section>;
}

const sectionStyle: React.CSSProperties = {
  display: 'flex', flexDirection: 'column', gap: 8,
  padding: '10px 0',
};
const hintStyle: React.CSSProperties = {
  fontSize: 11.5, color: theme.textDim, marginTop: 4, lineHeight: 1.5,
};
const errorStyle: React.CSSProperties = {
  fontSize: 11.5, color: theme.danger, marginTop: 4, lineHeight: 1.5,
};
const smallBtn: React.CSSProperties = {
  fontSize: 11.5, padding: '3px 10px', borderRadius: 6,
  border: `0.5px solid ${theme.border}`, background: 'transparent',
  color: theme.text, cursor: 'pointer', whiteSpace: 'nowrap',
};
const primaryBtn: React.CSSProperties = {
  background: theme.accent, color: theme.onAccent, borderColor: 'transparent', fontWeight: 650,
};
