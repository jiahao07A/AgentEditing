import { useEffect, useRef, useState } from 'react';
import { useT } from '../../i18n/locale';
import { theme } from '../../theme';
import {
  cancelModelPackInstall, deleteModelPack, installModelPack,
} from '../../../shared/model-packs/client';
import { useVisualModelPacks } from '../../media/semantic-search/useVisualModelPacks';
import { ModelDownloadProgress } from '../../media/semantic-search/ModelDownloadProgress';
import { useActiveSemanticScope, useCurrentSemanticProject,
  forgetLargeSelections, invalidateSemanticSession, otherSlot, resetSlot, selectedIndex } from '../../media/semantic-search/semanticSelection';
import { clearSemanticVectors } from '../../media/semantic-search/vectorStore';
import { prepareSemanticModel } from '../../media/semantic-search/prepareSemanticModel';
import { isSemanticMedia } from '../../media/semantic-search/mediaFrames';

export function SemanticModelPackPane() {
  const t = useT();
  const project = useCurrentSemanticProject();
  const active = useActiveSemanticScope(project?.id ?? '');
  const count = project?.assets.filter(isSemanticMedia).length;
  const { packs, error: catalogError, refresh } = useVisualModelPacks();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => operation.current?.abort(), [project?.id]);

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
      refresh();
    }
  }

  return <section style={sectionStyle}>
    <strong>{t('画面语义搜索模型包')}</strong>
    <div style={hintStyle}>{t('下载后，在素材栏打开本地语义搜索，启用模型并分析画面。素材不会上传。')}</div>
    {count !== undefined && <div style={hintStyle}>{t('当前工程有 {n} 个视频和图片。切换模型时会单独分析，关闭设置可暂停。', { n: count })}</div>}
    {(error || catalogError) && <div role="alert" style={errorStyle}>
      {catalogError ? t('无法读取模型状态') : t('操作失败，请重试。')}
      <details><summary>{t('查看错误详情')}</summary>{error || catalogError}</details>
      <button style={smallBtn} onClick={() => { setError(''); refresh(); }}>{t('重新检查')}</button>
    </div>}
    {!packs.length && !catalogError && <span role="status">{t('正在检查画面模型…')}</span>}
    {packs.map(pack => {
      const large = pack.id === 'visual-semantics-large';
      if (large && !window.openChatCutDesktop?.inference) return null;
      const scope = project && selectedIndex(project.id, large);
      const selected = scope === active;
      const downloading = pack.status === 'downloading';
      const ready = pack.status === 'installed';
      return <div key={pack.id} style={{ ...sectionStyle, borderTop: '1px solid ' + theme.border }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
          <strong>{large ? t('高清模型') + ' · Large 336' : t('标准模型') + ' · Base 224'}</strong>
          {!downloading && <span style={{ color: ready ? theme.success : theme.textMuted }}>
            {ready ? selected ? t('当前工程已选用') : t('已安装') : pack.status === 'error' ? t('模型安装失败') : t('模型未安装')}
          </span>}
        </div>
        <div style={hintStyle}>
          {t('下载大小')} {(pack.sizeBytes / 1e6).toFixed(1)} MB · {t('已占用')} {(pack.installedBytes / 1e6).toFixed(1)} MB
          · {t('建议内存')} {pack.recommendedMemoryBytes / 2 ** 30} GiB
          {large && <div>{t('实验模型，需要桌面原生推理。优先使用 GPU，失败时回退 CPU。权重许可未标明。')}</div>}
        </div>
        {pack.status === 'error' && pack.error && <details style={errorStyle}><summary>{t('查看错误详情')}</summary>{pack.error}</details>}
        {downloading && <ModelDownloadProgress pack={pack} stale={!!catalogError} />}
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {!ready && <button style={downloading ? smallBtn : { ...smallBtn, ...primaryBtn }} disabled={busy}
            onClick={() => void run(() => downloading ? cancelModelPackInstall(pack.id, {}) : installModelPack(pack.id, {}))}>
            {downloading ? t('取消下载') : pack.status === 'error' ? t('重新下载') : t('下载并校验')}
          </button>}
          {ready && project && !selected && <button style={{ ...smallBtn, ...primaryBtn }} disabled={busy}
            onClick={() => void run(signal => prepareSemanticModel(project, large, signal, setProgress))}>
            {t('分析素材并切换模型')}
          </button>}
          {ready && <button style={smallBtn} disabled={busy} onClick={() => {
            if (window.confirm(t('卸载此模型？已建索引将保留。'))) void run(async () => {
              await deleteModelPack(pack.id, {});
              if (large) forgetLargeSelections();
              if (selected) invalidateSemanticSession();
            });
          }}>{t('卸载模型')}</button>}
          {scope && !catalogError && <button style={smallBtn} disabled={busy} onClick={() => {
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
    {progress && <div role="status">{t('正在分析画面…')} {progress} <button style={smallBtn} onClick={() => operation.current?.abort()}>{t('取消')}</button></div>}
  </section>;
}

const sectionStyle: React.CSSProperties = {
  display: 'flex', flexDirection: 'column', gap: 8,
  padding: '10px 0',
};
const hintStyle: React.CSSProperties = {
  fontSize: 11.5, color: theme.textMuted, marginTop: 4, lineHeight: 1.5,
};
const errorStyle: React.CSSProperties = {
  fontSize: 11.5, color: theme.danger, marginTop: 4, lineHeight: 1.5,
};
const smallBtn: React.CSSProperties = {
  fontSize: 11.5, padding: '3px 10px', borderRadius: 6,
  border: `0.5px solid ${theme.border}`, background: 'transparent',
  color: theme.text, cursor: 'pointer', whiteSpace: 'normal', minHeight: 30,
};
const primaryBtn: React.CSSProperties = {
  background: theme.accent, color: theme.onAccent, borderColor: 'transparent', fontWeight: 650,
};
