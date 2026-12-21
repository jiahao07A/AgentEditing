import { Icon } from '../components/icons';
import { useT } from '../i18n/locale';
import type { ActiveDirectoryWatch } from './useDirectoryImport';

interface DirectoryImportActionsProps {
  onStopWatch: () => void;
  activeWatch: ActiveDirectoryWatch | null;
  watchBusy: boolean;
  run: (action: () => void) => void;
}

export function DirectoryImportActions({ activeWatch, watchBusy, run, onStopWatch }: DirectoryImportActionsProps) {
  const t = useT();
  if (!activeWatch && !watchBusy) return null;
  return <div style={{ display: 'grid', gap: 4, maxWidth: 310, overflowWrap: 'anywhere' }}>
    <strong>{t('管理监听文件夹')}</strong>
    {activeWatch?.summary && <small>{activeWatch.summary}</small>}
    <button type="button" onClick={() => run(onStopWatch)}>
      <Icon name="x" size={15} />{watchBusy
        ? t('取消准备监听文件夹')
        : t('停止监听文件夹「{dir}」', { dir: activeWatch?.directoryName ?? '' })}
    </button>
    <small>{t('停止监听后，已导入的素材会保留。')}</small>
  </div>;
}
