import { areModelPacksInstalled } from '../../../shared/model-packs/client';
import { isSemanticMedia } from './mediaFrames';
import { samplingKey, slotPolicy, slotSamplingConfig } from './samplingConfig';
import { SemanticClient } from './semanticClient';
import { indexSemanticAssets, loadWithFallback, syncCachedAssets } from './semanticOperations';
import { activeSemanticScope, checkStagingSlot, commitIndex, currentSemanticProject, hasPendingSlot, publication, otherSlot, pendingPolicy, selectedIndex, type SemanticProject } from './semanticSelection';
import { validEmbedding } from './vectorIntegrity';
import { readFreshVectors } from './vectorStore';
import type { SemanticVectorRecord } from './types';

export function verifiedAssets(records: SemanticVectorRecord[], scope: string, policy?: string, since = 0) {
  const ids = new Set<string>();
  const invalid = new Set<string>();
  for (const record of records) {
    // An IDB-only copy is durable. A failed remote sync remains visible to
    // indexHealth and can be retried without mixing it with older SQLite rows.
    if ((since && !(Number(record.generation?.split('-')[0]) >= since))
      || (record.pendingSync && !record.generation)
      || record.scopeId !== scope || !validEmbedding(scope, record.vector)
      || (policy && record.samplingKey?.split(':uniform:')[0] !== policy) || record.samplingKey?.endsWith(':uniform:failed')) {
      invalid.add(record.assetId);
    } else ids.add(record.assetId);
  }
  for (const id of invalid) ids.delete(id);
  return ids;
}

// A new attempt must never accept matching but stale rows from an earlier
// rebuild of this slot (e.g. if decoding one source fails this time).
export function beginRebuild(scope: string, policy: string) {
  const key = 'cc.semanticRebuild.' + scope;
  const prefix = policy + '@';
  const previous = localStorage.getItem(key);
  const timestamp = previous?.startsWith(prefix) ? Number(previous.slice(prefix.length)) : 0;
  const since = Number.isSafeInteger(timestamp) && timestamp > 0 && timestamp <= Date.now() ? timestamp : Date.now();
  localStorage.setItem(key, prefix + since);
  return { since, resume: timestamp === since, key };
}

// Unversioned Base rows predate sampling controls. Preserve those rows, but
// never treat two conflicting explicit policies as one completed build.
function canReuse(scope: string, records: SemanticVectorRecord[], count: number) {
  return slotPolicy(records) !== null && verifiedAssets(records, scope).size === count;
}

export function switchTarget(scope: string, records: SemanticVectorRecord[], count: number, policy: string) {
  const saved = slotPolicy(records);
  if (canReuse(scope, records, count)) return { scope, policy: saved ?? policy };
  const incompatible = records.some(r => r.samplingKey?.split(':uniform:')[0] !== policy);
  return { scope: incompatible ? otherSlot(scope) : scope, policy };
}

export async function publishAfterRetry(scope: string, rows: SemanticVectorRecord[], count: number) {
  if (!hasPendingSlot(scope) || rows.some(r => r.pendingSync || !r.generation)) return;
  const policy = pendingPolicy(scope);
  if (policy && rows.some(r => r.samplingKey && r.samplingKey.split(':uniform:')[0] !== policy)) return;
  if (count && canReuse(scope, rows, count)) await commitIndex(scope, rows, false);
}

export async function prepareSemanticModel(project: SemanticProject, large: boolean,
  signal: AbortSignal, report: (message: string) => void) {
  const local = selectedIndex(project.id, large);
  const shared = await publication(project.id, large);
  signal.throwIfAborted();
  const previous = hasPendingSlot(local) ? local : shared.scope ?? local;
  const active = activeSemanticScope(project.id);
  const client = SemanticClient.forScope(previous);
  const cancel = () => client.cancel();
  signal.addEventListener('abort', cancel);
  const assets = project.assets.filter(isSemanticMedia);
  const pack = large ? 'visual-semantics-large' : 'visual-semantics-lite';
  const requested = samplingKey();
  try {
    report('0 / ' + assets.length);
    if (!await areModelPacksInstalled([pack])) throw new Error('Model pack unavailable');
    signal.throwIfAborted();
    await loadWithFallback(client, 'webgpu', signal, device => client.load(device));
    signal.throwIfAborted();
    const saved = await readFreshVectors(previous, assets, undefined, signal);
    const reuse = canReuse(previous, saved, assets.length);
    const desired = pendingPolicy(previous) ?? requested;
    const { scope, policy } = switchTarget(previous, saved, assets.length, desired);
    if (scope !== previous) await checkStagingSlot(scope);
    const staging = scope !== shared.scope || hasPendingSlot(scope);
    const rows = scope === previous ? saved : await readFreshVectors(scope, assets, undefined, signal);
    const existing = verifiedAssets(rows, scope, reuse ? undefined : policy);
    if (reuse && rows.some(row => !row.generation)) {
      await syncCachedAssets(scope, assets, rows, signal, staging);
    }
    const pending = assets.filter(asset => !existing.has(asset.id));
    await indexSemanticAssets(scope, client, pending, signal, progress => {
      report([client.backend, (existing.size + progress.completed) + ' / ' + assets.length,
        progress.detail?.name, progress.detail?.stage].filter(Boolean).join(' · '));
    }, project.fps, slotSamplingConfig(policy), staging);
    signal.throwIfAborted();
    const final = await readFreshVectors(scope, assets, undefined, signal);
    const verified = verifiedAssets(final, scope, reuse ? undefined : policy);
    if ((reuse && !canReuse(scope, final, assets.length)) || assets.some(asset => !verified.has(asset.id))) {
      throw new Error('Incomplete index: ' + verified.size + '/' + assets.length);
    }
    if (!await areModelPacksInstalled([pack])) throw new Error('Model pack unavailable');
    signal.throwIfAborted();
    if (project !== currentSemanticProject() || requested !== samplingKey()) throw new Error('Project or sampling changed');
    if (local !== selectedIndex(project.id, large) || active !== activeSemanticScope(project.id)) throw new Error('Index changed');
    if (!staging && (await publication(project.id, large)).generation !== shared.generation) throw new Error('Index changed');
    signal.throwIfAborted();
    await commitIndex(scope, final, true, staging, shared.generation);
  } finally {
    signal.removeEventListener('abort', cancel);
    client.dispose();
  }
}
