import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ModelPackCatalogEntry } from '../../../shared/model-packs/catalog';
import { fetchModelPackCatalog, MODEL_PACK_CATALOG_CHANGE_EVENT } from '../../../shared/model-packs/client';

const POLL_MS = 1500;
const MAX_RETRIES = 3;

interface CatalogSnapshot {
  request: { scope: string | null; revision: number };
  packs: readonly ModelPackCatalogEntry[];
  error: string;
}

export function useVisualModelPacks(scope: string | null = 'settings') {
  const [revision, reload] = useState(0);
  const refresh = useCallback(() => reload(n => n + 1), []);
  // A resumed subscription must never act on a catalog captured before the pause.
  // In particular, an old "absent" would undo a model switch made in Settings.
  const request = useMemo(() => ({ scope, revision }), [scope, revision]);
  const [snapshot, setSnapshot] = useState<CatalogSnapshot>();
  useEffect(() => {
    if (request.scope === null) return;
    let active = true;
    let failures = 0;
    let downloads: readonly ModelPackCatalogEntry[] = [];
    let timer: number | undefined;
    const poll = async () => {
      try {
        const catalog = await fetchModelPackCatalog();
        if (!active) return;
        const visual = catalog.filter(p => p.id.startsWith('visual-semantics-'));
        if (!visual.length) throw new Error('Missing visual model catalog');
        failures = 0;
        downloads = visual.filter(p => p.status === 'downloading');
        setSnapshot({ request, packs: visual, error: '' });
        if (downloads.length) timer = window.setTimeout(poll, POLL_MS);
      } catch (reason) {
        if (!active) return;
        // Last-known downloads remain cancelable. Never infer installation or removal from an error.
        setSnapshot({ request, packs: downloads, error: String(reason) });
        if (++failures <= MAX_RETRIES) timer = window.setTimeout(poll, POLL_MS * failures);
      }
    };
    void poll();
    const onChange = () => {
      active = false;
      window.clearTimeout(timer);
      refresh();
    };
    window.addEventListener(MODEL_PACK_CATALOG_CHANGE_EVENT, onChange);
    return () => {
      active = false;
      window.clearTimeout(timer);
      window.removeEventListener(MODEL_PACK_CATALOG_CHANGE_EVENT, onChange);
    };
  }, [request, refresh]);
  const current = snapshot?.request === request ? snapshot : undefined;
  return { packs: current?.packs ?? [], error: current?.error ?? '', refresh };
}
