import { useT } from '../../i18n/locale';
import { useState } from 'react';
import { checkBins, emptyBins, newSelect, type Select, type SharedSource } from '../../../shared/shared-bins';
import { activeTimeline, type MediaAsset } from '../../editor/types';
import { setProjectLicense } from '../../editor/sharedPlacement';
import { showAppToast } from '../../ui/appToast';
import { MediaListDialog } from '../MediaPoolDialogs';
import { inspectSources } from './client';
import { SelectEditor } from './SelectEditor';
import { useSharedWorkspace } from './workspace';

export function ProjectLicense({ asset }: { asset: MediaAsset }) {
  const t = useT();
  const host = useSharedWorkspace();
  const [editing, setEditing] = useState<{ source: SharedSource; initial: Select }>();
  if (!host || asset.importPending || !asset.src.startsWith('/media/uploads/') ||
    !['video', 'image'].includes(asset.kind) || (asset.sharedSource && !asset.sharedSource.local)) return null;
  const close = () => setEditing(undefined);
  const report = (e: unknown) => showAppToast(String(e), { error: true });
  async function open() {
    const status = (await inspectSources([asset.src]))[asset.src];
    if (!status || (asset.sharedSource && status.stamp !== asset.sharedSource.stamp))
      throw Error(t('原片离线或已换版，请先重新链接'));
    const source = { ...status, id: asset.id, asset, fps: activeTimeline(host!.getDoc()).fps };
    setEditing({ source, initial: asset.sharedSource?.selection ?? newSelect(source) });
  }
  async function save(selection: Select) {
    const source = editing!.source;
    checkBins({ ...emptyBins(), sources: [source], selects: [selection] });
    const status = (await inspectSources([source.asset.src]))[source.asset.src];
    if (status?.stamp !== source.stamp || host!.getDoc().assets.find((a) => a.id === asset.id) !== asset)
      throw Error(t('素材已变化，请重新核对'));
    host!.applyDoc(setProjectLicense(host!.getDoc(), source, selection));
    close();
  }
  return <>
    <button onClick={() => void open().catch(report)}>{t('素材许可')}</button>
    {editing && <MediaListDialog title={t('本工程素材许可')} detail={t('{name} · 仅保存在本工程', { name: asset.name })} onClose={close}>
      <div className="sb" style={{ maxHeight: '64vh' }}>
        <SelectEditor {...editing} licenseOnly save={(s) => void save(s).catch(report)} cancel={close} />
      </div>
    </MediaListDialog>}
  </>;
}
