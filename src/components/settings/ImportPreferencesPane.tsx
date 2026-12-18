import { useT } from '../../i18n/locale';
import { useState } from 'react';
import {
  canReferenceLocalMedia,
  commitImportLimit,
  defaultImportSettings,
  importSettingsKey,
  importLimits,
  readImportSettings,
  type ImportPreferences,
} from '../../media/importOptions';

export function ImportPreferencesPane() {
  const t = useT();
  const [settings, setSettings] = useState(readImportSettings);
  const [notice, setNotice] = useState(t('修改自动保存在本机，下次打开导入窗口时生效。'));
  const desktop = canReferenceLocalMedia();
  function save(patch: Partial<ImportPreferences>) {
    const next = { ...settings, ...patch };
    next.videos = Math.min(next.total, next.videos);
    try {
      localStorage.setItem(importSettingsKey, JSON.stringify(next));
      setSettings(next);
      setNotice(t('已保存在本机，下次打开导入窗口时生效。'));
      return true;
    } catch {
      setNotice(t('无法保存，请检查本地存储权限。'));
      return false;
    }
  }
  function limit(key: 'scan' | 'total' | 'videos') {
    const max = key === 'videos' ? Math.min(importLimits.videos, settings.total) : importLimits[key];
    return <span className="cc-import-limit">
      <small>1–{max}</small>
      <input key={key + settings[key]} type="number" inputMode="numeric" min={1} max={max} step={1}
        defaultValue={settings[key]}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
        onBlur={(event) => {
          const value = commitImportLimit(event.currentTarget, settings[key]);
          if (value !== settings[key] && !save({ [key]: value })) event.currentTarget.value = String(settings[key]);
        }} />
    </span>;
  }
  return (
    <div className="cc-import-preferences">
      <h3>{t('素材导入')}</h3>
      <label>
        {t('目录读取并发')}
        {limit('scan')}
      </label>
      <p>{t('仅影响扫描文件信息，不增加同时转码的视频数。机械硬盘或网络目录卡顿时请降低此值。')}</p>
      <label>
        {t('总并发上限')}
        {limit('total')}
      </label>
      <label>
        {t('视频并发上限')}
        {limit('videos')}
      </label>
      <p>{t('视频占用总名额。相同大小的文件依次处理。高并发会增加内存和转码负载，可在导入时临时调低。')}</p>
      {(desktop || settings.storage === 'reference') && (
        <label>
          {t('默认存储方式')}
          <select
            value={settings.storage}
            onChange={(e) => save({ storage: e.target.value as ImportPreferences['storage'] })}
          >
            <option value="auto">{t('优先引用原片')}</option>
            <option value="reference" disabled={!desktop}>
              {t('仅引用原片')}
            </option>
            <option value="copy">{t('复制到工程')}</option>
          </select>
        </label>
      )}
      <p>
        {desktop
          ? t('引用不会复制原片，请保留原片位置。仅引用模式下，无法建立引用的文件会报告失败。')
          : t('浏览器只能上传副本。需要直接引用原片时，请使用桌面版。')}
      </p>
      <button type="button" onClick={() => save(defaultImportSettings)}>
        {t('恢复导入默认值')}
      </button>
      <p role="status">{notice}</p>
    </div>
  );
}
