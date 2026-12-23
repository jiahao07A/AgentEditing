import { addSource, type SharedBins } from '../../../shared/shared-bins';
import type { MediaFolder } from '../../editor/types';
import { openImportDialog } from '../importDialog';
import { importMedia } from '../upload';
import { createImportContentIdentityHooks } from '../importContentIdentity';
import { readBins, saveBins } from './client';

export async function importToBins(
  bins: SharedBins,
  folder: string | undefined,
  label: string,
  fps: number,
  signal: AbortSignal,
  changed: (bins: SharedBins) => void,
  report: (message: string | null) => void,
) {
  const created: MediaFolder[] = [];
  let current = bins;
  let queue = Promise.resolve();
  await openImportDialog({
    signal,
    parent: folder,
    folders: bins.folders,
    assets: bins.sources.map((s) => s.asset),
    create(name, parentId) {
      const id = crypto.randomUUID();
      created.push({ id, name, parentId });
      return id;
    },
    shared: {
      label,
      collect(asset, parent) {
        const pending = queue.then(async () => {
          if (signal.aborted) throw Error('已取消');
          const next = await readBins();
          for (const f of created) if (!next.folders.some((x) => x.id === f.id)) next.folders.push(f);
          addSource(next, asset, fps, parent);
          current = await saveBins(next);
          changed(current);
        });
        queue = pending.catch(() => {});
        return pending;
      },
    },
    move: () => {},
    busy: () => {},
    progress: () => {},
    report,
    upload: (file, onProgress, lifecycle) =>
      importMedia(file, fps, {
        onProgress,
        onNormalization: lifecycle?.onNormalization,
        fromImportDialog: true,
        autoTranscribe: Promise.resolve(false),
        ...createImportContentIdentityHooks({
          getAssets: () => current.sources.map((s) => s.asset),
          onCanonical: () => {},
        }),
      }),
    importDocument: async () => {
      report('共享媒体夹仅支持视频、图片与音频');
      return false;
    },
  });
}
