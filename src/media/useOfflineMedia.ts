import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ProjectDoc } from '../editor/types';
import { ensureMediaSrcs, isMediaSrcReachable } from '../persist/mediaBlobStore';
import { matchesRecoveryRevision, mediaSources, type RecoveryRevision } from './recoverySources';
export { mediaSources } from './recoverySources';

type Sources = Pick<ProjectDoc, 'assets' | 'timelines'>;
interface Check {
  src: string;
  revision: RecoveryRevision;
  due: number;
  busy?: boolean;
  retryOnline?: boolean;
}

interface Dependencies {
  recover: typeof ensureMediaSrcs;
  probe: typeof isMediaSrcReachable;
  publish: (missing: Set<string>) => void;
  delay?: number;
  clock?: () => number;
}

export function createMediaChecks({ recover, probe, publish, delay = 450, clock = Date.now }: Dependencies) {
  const records = new Map<string, Check>(),
    offline = new Set<string>(),
    pending = new Set<Check>();
  let timer: ReturnType<typeof setTimeout> | undefined,
    running = 0,
    stopped = false;
  function change(src: string, missing: boolean) {
    if (offline.has(src) === missing) return;
    if (missing) offline.add(src);
    else offline.delete(src);
    publish(new Set(offline));
  }
  function current(job: Check) {
    return !stopped && records.get(job.src) === job;
  }
  async function check(job: Check) {
    const { src } = job;
    if (src.startsWith('/media/uploads/')) {
      // The native recovery operation already checks availability before restoring.
      const result = await recover([src], rec => current(job) &&
        matchesRecoveryRevision(job.revision, rec.sourceRevision)).catch(() => null);
      if (!current(job)) return;
      if (result?.ok?.includes(src)) return true;
    }
    return probe(src);
  }
  function pump() {
    if (stopped || timer !== undefined) return;
    while (running < 4 && pending.size) {
      const job = pending.values().next().value!;
      pending.delete(job);
      running++;
      job.busy = true;
      check(job)
        .catch(() => false)
        .then((ok) => {
          if (!current(job)) return;
          job.busy = false;
          if (!ok && job.retryOnline) {
            job.retryOnline = false;
            pending.add(job);
            return;
          }
          job.retryOnline = false;
          job.due = clock() + (ok ? 60000 : 5000);
          change(job.src, !ok);
        })
        .finally(() => {
          running--;
          pump();
        });
    }
  }
  function schedule() {
    // Bound the wait even while batches continuously add new sources.
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      refresh();
    }, delay);
  }
  function refresh() {
    if (stopped) return;
    const now = clock();
    for (const job of records.values()) if (!job.busy && job.due <= now) pending.add(job);
    pump();
  }
  function online() {
    // A short outage may end before the negative cache expires, or while
    // an old request is still failing. Retry failures once on reconnection.
    for (const job of records.values()) {
      if (job.busy) job.retryOnline = true;
      else if (offline.has(job.src)) job.due = 0;
    }
    refresh();
  }
  function sync(sources: Map<string, RecoveryRevision>) {
    if (stopped) return;
    let changed = false;
    for (const [src, job] of records) {
      if (sources.has(src) && sources.get(src) === job.revision) continue;
      changed = true;
      pending.delete(job);
      records.delete(src);
      change(src, false);
    }
    for (const [src, revision] of sources) {
      if (records.has(src)) continue;
      records.set(src, { src, revision, due: 0 });
      changed = true;
    }
    if (changed) schedule();
  }
  function mark(src: string) {
    const old = records.get(src);
    if (!old || stopped) return;
    // Repeated playback failures must not invalidate a scheduled or running
    // recovery, or restart its debounce window indefinitely.
    if (offline.has(src) && (old.busy || old.due === 0 || old.due > clock())) return;
    pending.delete(old);
    records.set(src, { src, revision: old.revision, due: 0 });
    change(src, true);
    schedule();
  }
  function stop() {
    stopped = true;
    clearTimeout(timer);
    pending.clear();
    records.clear();
  }
  return { sync, refresh, online, mark, stop };
}

export function useOfflineMedia(doc: Sources, projectId: string) {
  const scope = useMemo(() => ({ projectId, empty: new Set<string>() }), [projectId]);
  const [snapshot, publish] = useState<{ scope: typeof scope; missing: Set<string> }>();
  const offlineSrcs = snapshot?.scope === scope ? snapshot.missing : scope.empty;
  const offlineSrcsRef = useRef(offlineSrcs);
  const manager = useRef<ReturnType<typeof createMediaChecks> | null>(null);
  useEffect(() => {
    offlineSrcsRef.current = offlineSrcs;
  }, [offlineSrcs]);
  useEffect(() => {
    const checks = createMediaChecks({
      recover: ensureMediaSrcs,
      probe: isMediaSrcReachable,
      publish: (missing) => publish({ scope, missing }),
    });
    manager.current = checks;
    window.addEventListener('focus', checks.refresh);
    window.addEventListener('online', checks.online);
    return () => {
      window.removeEventListener('focus', checks.refresh);
      window.removeEventListener('online', checks.online);
      checks.stop();
      manager.current = null;
    };
  }, [scope]);
  useEffect(() => {
    manager.current?.sync(mediaSources({ assets: doc.assets, timelines: doc.timelines }));
  }, [projectId, doc.assets, doc.timelines]);
  return {
    offlineSrcs,
    offlineSrcsRef,
    offlineAssetIds: useMemo(
      () => new Set(doc.assets.filter((a) => offlineSrcs.has(a.src)).map((a) => a.id)),
      [doc.assets, offlineSrcs],
    ),
    markOffline: useCallback((src: string) => manager.current?.mark(src), []),
  };
}
