import { useMemo, useState } from 'react';
import type { MediaAsset } from '../../editor/types';
import { useT } from '../../i18n/locale';
import { showAppToast } from '../../ui/appToast';
import { scanConcurrency } from './indexSceneScan';
import {
  DEFAULT_SAMPLING_CONFIG, SHORT_CLIP_FLOOR, normalizeSamplingConfig,
  samplingPresets, uniformFrameCount, samplingKey, readSamplingConfig, writeSamplingConfig,
  type SemanticSamplingConfig,
} from './samplingConfig';

type NumberField = Exclude<keyof SemanticSamplingConfig, 'enhanced'>;

export function SemanticSettings({ large, assets, fps, browserCpu, saved, back }: {
  large: boolean; assets: MediaAsset[]; fps: number; browserCpu: boolean; saved: () => void; back: () => void;
}) {
  const t = useT();
  const [original] = useState(() => readSamplingConfig(large));
  const [draft, setDraft] = useState(original);
  const [error, setError] = useState('');
  const estimate = useMemo(() => {
    const config = normalizeSamplingConfig(draft);
    return assets.reduce((sum, asset) => sum + (asset.kind === 'video'
      ? uniformFrameCount(asset.durationInFrames / fps, config) : 1), 0);
  }, [assets, fps, draft]);
  const preset = Object.entries(samplingPresets).find(([, values]) =>
    Object.entries(values).every(([key, value]) => draft[key as keyof SemanticSamplingConfig] === value))?.[0];
  const changed = samplingKey(original) !== samplingKey(draft);
  const save = (form: HTMLFormElement) => {
    // Native submit validation cannot focus controls inside a closed disclosure.
    const invalid = form.querySelector<HTMLInputElement>('input:invalid');
    if (invalid) {
      const group = invalid.closest('details');
      if (group) group.open = true;
      setError(invalid.validationMessage);
      invalid.focus();
      invalid.scrollIntoView({ block: 'nearest' });
      return;
    }
    const next = normalizeSamplingConfig(draft);
    writeSamplingConfig(next, large);
    const stored = readSamplingConfig(large);
    if (Object.keys(next).some(key => next[key as keyof SemanticSamplingConfig] !== stored[key as keyof SemanticSamplingConfig])) {
      setError(t('保存失败，请检查本地存储空间。'));
      return;
    }
    saved();
    showAppToast(changed ? t('已保存。重新分析全部素材后，已有画面将使用新设置。') : t('搜索设置已保存'));
  };
  const number = (field: NumberField, label: string, hint: string, min: number, max: number, step: number | 'any' = 1) =>
    <label className="cc-semantic-field">
      <span>{label}<small>{hint}</small></span>
      <input type="number" min={min} max={max} step={step} required
        value={Number.isNaN(draft[field]) ? '' : draft[field]}
        onChange={e => setDraft({ ...draft, [field]: e.target.valueAsNumber })} />
    </label>;

  return <form className="cc-semantic-settings" noValidate onChange={() => setError('')}
    onSubmit={e => { e.preventDefault(); save(e.currentTarget); }}>
    <div className="cc-semantic-body">
      <section>
        <strong>{t('画面分析精度')}</strong>
        <div className="cc-semantic-options" role="group" aria-label={t('画面分析精度')}>
          {([['quick', t('快速'), t('默认')], ['balanced', t('均衡'), t('更多细节')],
            ['fine', t('精细'), t('耗时较长')]] as const).map(([key, name, hint]) =>
            <button key={key} type="button" aria-pressed={preset === key}
              onClick={() => { setError(''); setDraft({ ...draft, ...samplingPresets[key] }); }}>
              {name}<small>{hint}</small>
            </button>)}
        </div>
        <small>{!preset && t('自定义') + ' · '}{t('按固定间隔估算约 {n} 帧，实际数量随镜头变化。', { n: estimate.toLocaleString() })}</small>
        <small>{t('已有素材需重新分析才能应用新精度。')}</small>
      </section>
      <section>
        <strong>{t('搜索结果')}</strong>
        {number('resultLimit', t('每类最多显示（条）'), t('分别限制画面和转写结果，范围 1–100。'), 1, 100)}
        {number('minimumScore', t('画面最低匹配分'), t('0–1，越高越严格。设为 0 不额外过滤。'), 0, 1, 'any')}
        {!large && <button type="button" onClick={() => { setError(''); setDraft({ ...draft, minimumScore: SHORT_CLIP_FLOOR }); }}>
          {t('减少短片误报，设为 {score}（可能漏掉弱匹配）', { score: SHORT_CLIP_FLOOR })}
        </button>}
      </section>
      <details>
        <summary>{t('高级匹配与查重')}</summary>
        {number('relativeFloor', t('与最高分的最低比例'), t('0.85 表示只保留得分达到最佳结果 85% 的画面。'), 0, 1, 'any')}
        {number('duplicateThreshold', t('判为疑似重复的相似度'), t('0–0.999，越高越严格，下次查重时生效。'), 0, 0.999, 'any')}
      </details>
      <details>
        <summary>{t('高级画面分析')}</summary>
        <label className="cc-semantic-field wide"><span>{t('镜头检测方式')}</span>
          <select value={draft.enhanced ? 'dense' : 'fast'}
            onChange={e => setDraft({ ...draft, enhanced: e.target.value === 'dense' })}>
            <option value="dense">{t('所有视频检测镜头并补充画面')}</option>
            <option value="fast">{t('仅长视频检测镜头')}</option>
          </select>
        </label>
        {draft.enhanced ? <label className="cc-semantic-field">
          <span>{t('同时检测的视频数')}<small>{t('编辑卡顿时可调低，下次分析生效。')}</small></span>
          <select value={draft.scanLanes} onChange={e => setDraft({ ...draft, scanLanes: Number(e.target.value) })}>
            <option value={0}>{t('自动')} ({scanConcurrency(navigator.hardwareConcurrency, 0, browserCpu)})</option>
            {[1, 2, 3].map(n => <option key={n} value={n}>{n}</option>)}
          </select>
        </label> : number('longVideoSeconds', t('长视频起始时长（秒）'), t('达到此时长才检测镜头，范围 10–600。'), 10, 600)}
        {number('intervalSeconds', t('抽取画面的间隔（秒）'), t('间隔越短，抽取越密，范围 1–300。'), 1, 300)}
        {number('maxFallbackFrames', t('按间隔抽取的帧数上限'), t('未检测镜头时，每条视频最多取 1–480 帧。'), 1, 480)}
        {number('maxSceneFrames', t('按镜头抽取的帧数上限'), t('检测到镜头时，每条视频最多取 1–480 帧。'), 1, 480)}
      </details>
    </div>
    <footer>
      {error && <span role="alert">{error}</span>}
      <button type="button" onClick={() => { setError(''); setDraft(DEFAULT_SAMPLING_CONFIG); }}>{t('恢复默认')}</button>
      <button type="button" onClick={back}>{t('取消')}</button>
      <button type="submit" className="primary">{t('保存设置')}</button>
    </footer>
  </form>;
}
