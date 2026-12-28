import { useLayoutEffect, useMemo, useState } from 'react';
import { isBrollProposal, replayProposalSelection, type Proposal } from '../../agent/proposal';
import { activeEditorState, type ProjectDoc, type TimelineState } from '../../editor/types';
import { useT } from '../../i18n/locale';
import { Icon } from '../icons';

export function ProposalCard({ proposal, currentDoc, title, onApply, onReject, onPreview, stale, onForceApply, onRePropose, busy }: {
  proposal: Proposal;
  currentDoc: ProjectDoc;
  title?: string;
  busy?: boolean;
  onApply: (selected: Set<number>) => void;
  onReject: () => void;
  onPreview: (state: TimelineState | null) => void;
  /** Proposal expiration (staleness): Real time footer change, still apply/re-propose/cancel three choices */
  stale?: boolean;
  onForceApply?: (selected: Set<number>) => void;
  onRePropose?: () => void;
}) {
  const t = useT();
  const ops = proposal.options[0].operations;
  const [selected, setSelected] = useState(() => new Set(ops.map((_, i) => i)));
  const [preview, setPreview] = useState(false);
  const broll = isBrollProposal(proposal);
  const allOn = selected.size === ops.length;
  const noneOn = selected.size === 0;
  const result = useMemo(() => {
    if (noneOn || (stale && broll)) return null;
    if (allOn && currentDoc === proposal.baseDoc) return proposal.resultState;
    try {
      return activeEditorState(replayProposalSelection(proposal, selected, currentDoc).result);
    } catch {
      return null;
    }
  }, [allOn, broll, currentDoc, noneOn, proposal, selected, stale]);
  useLayoutEffect(() => {
    if (!preview || !result) return;
    onPreview(result);
    return () => onPreview(null);
  }, [onPreview, preview, result]);
  const stopPreview = () => setPreview(false);
  const toggle = (i: number) => {
    const n = new Set(selected);
    const action=ops[i]?.actions[0];
    const group=action?.type==='tl.broll'?action.plan.group:undefined;
    ops.forEach((op,index)=>{
      const a=op.actions[0];
      if (index!==i && !(group && a?.type==='tl.broll' && a.plan.group===group)) return;
      if (selected.has(i)) n.delete(index);
      else n.add(index);
    });
    setSelected(n);
  };
  const selectAll = () => setSelected(new Set(ops.map((_, i) => i)));
  const selectNone = () => { stopPreview(); setSelected(new Set()); };
  const togglePreview = () => setPreview(on => !on);
  const apply = () => { stopPreview(); onApply(selected); };
  const reject = () => { stopPreview(); onReject(); };

  const unavailable = busy || noneOn || !result;

  return (
    <div className="cc-proposal">
      <header className="cc-proposal-head">
        <div className="cc-proposal-head-left">
          <span className="cc-proposal-icon" aria-hidden>
            <Icon name="sparkles" size={14} />
          </span>
          <div className="cc-proposal-titles">
            <div className="cc-proposal-title-row">
              <h3 className="cc-proposal-title">{title || proposal.title || t('编辑提案')}</h3>
              <span className="cc-proposal-badge" role="status">{t(busy ? '处理中…' : '待确认')}</span>
            </div>
            {proposal.summary ? (
              <p className="cc-proposal-summary">{proposal.summary}</p>
            ) : null}
          </div>
        </div>
        {proposal.totalImpact ? (
          <span className="cc-proposal-impact" title={t('影响范围')}>{proposal.totalImpact}</span>
        ) : null}
      </header>

      <div className="cc-proposal-ops-bar">
        <span className="cc-proposal-ops-label">
          {t('将执行')} <strong>{selected.size}</strong> {t('/ {total} 项', { total: ops.length })}
        </span>
        <div className="cc-proposal-ops-actions">
          <button type="button" className="cc-proposal-link" onClick={selectAll} disabled={busy || allOn}>{t('全选')}</button>
          <button type="button" className="cc-proposal-link" onClick={selectNone} disabled={busy || noneOn}>{t('清空')}</button>
        </div>
      </div>

      <ul className="cc-proposal-list">
        {ops.map((op, i) => {
          const on = selected.has(i);
          return (
            <li key={i} className={`cc-proposal-op${on ? '' : ' off'}`}>
              <label className="cc-proposal-op-label">
                <input
                  type="checkbox"
                  className="cc-proposal-check"
                  checked={on}
                  disabled={busy}
                  onChange={() => toggle(i)}
                />
                <span className="cc-proposal-check-ui" aria-hidden />
                <span className="cc-proposal-op-body">
                  <span className="cc-proposal-op-main">
                    <span className="cc-proposal-op-action">
                      {op.action}{(op.callCount ?? 1) > 1 ? ` ×${op.callCount}` : ''}
                    </span>
                    <span className="cc-proposal-op-target" title={op.target}>{op.target}</span>
                  </span>
                  <span className="cc-proposal-op-meta">
                    <span className="cc-proposal-tool">{op.tool}</span>
                    {op.impact ? <span className="cc-proposal-op-impact">{op.impact}</span> : null}
                  </span>
                </span>
              </label>
            </li>
          );
        })}
      </ul>

      {!noneOn && !result && !stale && (
        <div className="cc-proposal-warning" role="alert">
          {t('所选操作无法单独应用，请勾选所需的前置步骤。')}
        </div>
      )}
      {stale && (
        <div className="cc-proposal-warning" role="alert">
          {broll ? t('工程或配片授权已变化，请取消旧提案并重新发起配片。') : t('工程已在提案生成后发生变化：直接应用可能落错位置。')}
        </div>
      )}
      <footer className="cc-proposal-foot">
        <button
          type="button"
          className={`cc-proposal-preview${preview && result ? ' on' : ''}`}
          onClick={togglePreview}
          disabled={unavailable}
          title={t('在预览窗查看提案结果（不改正式时间线）')}
        >
          <span className="cc-proposal-preview-dot" />
          {preview && result ? t('预览中') : t('预览结果')}
        </button>
        <div className="cc-proposal-foot-right">
          <button type="button" className="cc-proposal-reject" disabled={busy} onClick={reject}>{stale ? t('取消') : t('拒绝')}</button>
          {stale ? (
            <>
              {onRePropose && (
                <button type="button" className="cc-proposal-reject" disabled={busy} onClick={() => { stopPreview(); onRePropose(); }}>{t('重新提案')}</button>
              )}
              {!broll && <button type="button" className="cc-proposal-apply" disabled={unavailable}
                onClick={() => { stopPreview(); onForceApply?.(selected); }}>
                {t('仍然应用')}
              </button>}
            </>
          ) : (
            <button
              type="button"
              className="cc-proposal-apply"
              disabled={unavailable}
              onClick={apply}
            >
              {t('应用')}{noneOn ? '' : ` ${selected.size}`}
            </button>
          )}
        </div>
      </footer>
    </div>
  );
}
