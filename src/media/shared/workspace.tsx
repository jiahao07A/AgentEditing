import { useT } from '../../i18n/locale';
import { createContext, useContext, type ReactNode } from 'react';
import type { ProjectDoc } from '../../editor/types';
import { activeTimeline } from '../../editor/types';
import { placeShared, registerSource } from '../../editor/sharedPlacement';
import { showAppToast } from '../../ui/appToast';
import { inspectSources, readBins } from './client';

type Host = { project: string; getDoc(): ProjectDoc; applyDoc(doc: ProjectDoc): void };
const Workspace = createContext<
  | (Host & {
      drop(id: string, track?: string, frame?: number): void;
    })
  | undefined
>(undefined);
export const useSharedWorkspace = () => useContext(Workspace);

export function SharedWorkspace({ children, ...host }: Host & { children: ReactNode }) {
  const t = useT();
  const { getDoc, applyDoc, project } = host;
  async function placeSelection(id: string, track?: string, from = 0) {
    const base = getDoc();
    const bins = await readBins();
    const select = bins.selects.find((s) => s.id === id && !s.archived);
    const source = bins.sources.find((s) => s.id === select?.source);
    if (!source || !select) throw Error(t('精选已失效，请刷新'));
    const status = await inspectSources([source.asset.src]);
    if (status[source.asset.src]?.stamp !== source.stamp) throw Error(t('原片离线或已换版'));
    if (getDoc() !== base) throw Error(t('工程已改变，请重试'));
    const { fps } = activeTimeline(base);
    const sourceIn = Math.ceil(select.inSec * fps - 1e-6);
    const to = from + Math.floor(select.outSec * fps + 1e-6) - sourceIn;
    const next = track
      ? placeShared(
          base,
          {
            select,
            source,
            sourceIn,
            from,
            to,
            project,
            itemId: crypto.randomUUID(),
            task: '',
            shot: '',
            baseline: '',
            line: '',
            reason: '',
            auto: false,
          },
          track,
        )
      : registerSource(base, source, select).doc;
    if (next !== base) applyDoc(next);
    showAppToast(next === base ? t('已在本工程中') : track ? t('已放入时间线') : t('已加入本工程'));
  }
  return (
    <Workspace.Provider
      value={{
        ...host,
        drop: (id, track, frame) => {
          void placeSelection(id, track, frame).catch((e) => showAppToast(e.message, { error: true }));
        },
      }}
    >
      {children}
    </Workspace.Provider>
  );
}
