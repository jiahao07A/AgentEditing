import { fetchModelPackCatalog } from '../../../shared/model-packs/client';
import { slotPolicy } from './samplingConfig';
import { useLayoutEffect, useSyncExternalStore } from 'react';
import { LARGE_SCOPE_PREFIX, SEMANTIC_LARGE_CANDIDATE, projectOfScope } from '../../../shared/vector-inference-contract';
import { kvGetFresh, kvSet } from '../../persist/sharedKv';
import { projectStoreRemoteAvailable, requestProjectStore } from '../../persist/projectStoreTransport';
import type { SemanticVectorRecord } from './types';
import type { MediaAsset } from '../../editor/types';
import { desktopNativeInferenceEnabled, DESKTOP_NATIVE_INFERENCE_CHANGE_EVENT } from '../../transcript/desktop-inference-preference';

export interface SemanticProject { id: string; assets: MediaAsset[]; fps: number }
let project: SemanticProject | null = null;
let revision = 0;
export const indexRevision = () => revision;
export function invalidateSemanticSession() {
  revision++;
  notify();
}
export const useIndexRevision = () => useSyncExternalStore(subscribe, indexRevision);
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(listener => listener());
const key = (id: string) => 'cc.semanticModel.' + id;
function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  window.addEventListener(DESKTOP_NATIVE_INFERENCE_CHANGE_EVENT, listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
    window.removeEventListener(DESKTOP_NATIVE_INFERENCE_CHANGE_EVENT, listener);
  };
}

export function useSemanticProject(id: string, assets: MediaAsset[] | undefined, fps: number) {
  useLayoutEffect(() => {
    const next = { id, assets: assets ?? [], fps };
    project = next;
    notify();
    return () => { if (project === next) { project = null; notify(); } };
  }, [id, assets, fps]);
}

export const currentSemanticProject = () => project;
export const useCurrentSemanticProject = () => useSyncExternalStore(subscribe, currentSemanticProject);
export function selectedIndex(id: string, large: boolean) {
  const root = (large ? LARGE_SCOPE_PREFIX : '') + id;
  try { return localStorage.getItem('cc.semanticSlot.' + root) === 'next' ? root + '~next' : root; }
  catch { return root; }
}
export function otherSlot(scope: string) {
  return scope.endsWith('~next') ? scope.slice(0, -5) : scope + '~next';
}
export function resetSlot(scope: string) {
  localStorage.removeItem('cc.semanticSlot.' + (scope.endsWith('~next') ? otherSlot(scope) : scope));
  notify();
}
export function activateSlot(scope: string) {
  const next = scope.endsWith('~next');
  localStorage.setItem('cc.semanticSlot.' + (next ? otherSlot(scope) : scope), next ? 'next' : 'original');
  notify();
}
// Publish only fully synced slots across origins. Model preference stays local.
export async function commitIndex(scope: string, rows: SemanticVectorRecord[], switchModel: boolean,
  staging?: boolean, expectedGeneration?: string | null) {
  const id = projectOfScope(scope);
  const large = scope.startsWith(LARGE_SCOPE_PREFIX);
  const pending = 'cc.semanticLocal.' + (large ? LARGE_SCOPE_PREFIX : '') + id;
  const name = large ? 'semantic-large:' : 'semantic-base:';
  const localOnly = rows.some(row => row.pendingSync);
  const fenceKey = 'cc.semanticFence.' + scope;
  const savedFence = hasPendingSlot(scope) ? localStorage.getItem(fenceKey) : null;
  const expected = savedFence !== null ? savedFence || null : expectedGeneration;
  if (rows.length && !localOnly && staging !== false && rows.every(row => row.generation)) {
    if (projectStoreRemoteAvailable()) {
      const generations = Object.fromEntries(rows.map(r => [r.assetId, r.generation!]));
      const result = await requestProjectStore({ operation: 'semantic-vectors-publish', scopeId: scope,
        generations, expectedGeneration: expected ?? null });
      if (!('ok' in result) || !result.ok) throw new Error('Semantic publication failed');
    } else {
      await kvSet(name + id, { next: scope.endsWith('~next'), generation: rows[0]?.generation });
    }
  }
  // A normal supplement of the already selected slot needs only row-level
  // retry. Only an unpublished slot must fence writes against other publishers.
  if (localOnly && (hasPendingSlot(scope) || (staging ?? await needsStaging(scope)))) {
    const policy = slotPolicy(rows);
    localStorage.setItem(fenceKey, expected ?? '');
    if (policy && !hasPendingSlot(scope)) localStorage.setItem('cc.semanticPolicy.' + scope, policy);
    localStorage.setItem(pending, scope);
  } else {
    localStorage.removeItem(pending);
    localStorage.removeItem(fenceKey);
    localStorage.removeItem('cc.semanticPolicy.' + scope);
  }
  activateSlot(scope);
  if (switchModel) selectSemanticModel(id, large);
}

export async function publication(id: string, large: boolean) {
  const key = (large ? 'semantic-large:' : 'semantic-base:') + id;
  type Pointer = { next: boolean; generation?: string };
  let saved: Pointer | undefined;
  if (projectStoreRemoteAvailable()) {
    const entry = await requestProjectStore({ operation: 'entry', key });
    if (!('found' in entry)) throw new Error('Unable to verify semantic index');
    saved = entry.found ? entry.value as Pointer : undefined;
  } else saved = await kvGetFresh<Pointer>(key);
  const scope = typeof saved?.next === 'boolean'
    ? (large ? LARGE_SCOPE_PREFIX : '') + id + (saved.next ? '~next' : '') : undefined;
  return { scope, generation: saved?.generation ?? null };
}

async function publishedSlot(id: string, large: boolean) {
  return (await publication(id, large)).scope;
}

// An empty local preference defaults to the original slot, but that does
// not prove a first build has been published. Capture this before any write.
export async function needsStaging(scope: string) {
  if (hasPendingSlot(scope)) return true;
  const published = await publishedSlot(projectOfScope(scope), scope.startsWith(LARGE_SCOPE_PREFIX));
  return published !== scope;
}

export async function prepareSupplement(scope: string, policy: string) {
  if (hasPendingSlot(scope)) return;
  const current = await publication(projectOfScope(scope), scope.startsWith(LARGE_SCOPE_PREFIX));
  if (current.scope && current.scope !== scope) {
    activateSlot(current.scope);
    throw new Error('Index changed in another session. Retry.');
  }
  if (!current.scope) {
    const root = scope.endsWith('~next') ? otherSlot(scope) : scope;
    localStorage.setItem('cc.semanticPolicy.' + scope, policy);
    localStorage.setItem('cc.semanticFence.' + scope, '');
    localStorage.setItem('cc.semanticLocal.' + root, scope);
  }
}

export function pendingPolicy(scope: string) {
  return hasPendingSlot(scope) ? localStorage.getItem('cc.semanticPolicy.' + scope) ?? undefined : undefined;
}

// A different desktop origin may have rebuilt while this tab was open.
// Never use its published slot as a staging area.
export async function checkStagingSlot(target: string) {
  const { scope: saved, generation } = await publication(projectOfScope(target), target.startsWith(LARGE_SCOPE_PREFIX));
  if (saved === target || (!saved && !target.endsWith('~next') && hasPendingSlot(otherSlot(target)))) {
    if (hasPendingSlot(otherSlot(target))) {
      throw new Error('本地索引尚未同步，请先使用「补建并重试」。');
    }
    if (saved) activateSlot(saved);
    throw new Error('Index changed in another session. Retry.');
  }
  return generation;
}

export function hasPendingSlot(scope: string) {
  if (typeof localStorage === 'undefined') return false;
  const root = scope.endsWith('~next') ? otherSlot(scope) : scope;
  return localStorage.getItem('cc.semanticLocal.' + root) === scope;
}

export async function restoreSemanticSelection(id: string) {
  if (typeof localStorage === 'undefined') return;
  const [base, large] = await Promise.all([
    publishedSlot(id, false),
    publishedSlot(id, true),
  ]);
  for (const [root, saved] of [[id, base], [LARGE_SCOPE_PREFIX + id, large]] as const) {
    if (saved && !localStorage.getItem('cc.semanticLocal.' + root)) {
      localStorage.setItem('cc.semanticSlot.' + root, saved.endsWith('~next') ? 'next' : 'original');
    }
  }
  notify();
}

export function activeSemanticScope(id: string) {
  try {
    if (window.openChatCutDesktop?.inference && desktopNativeInferenceEnabled()
      && localStorage.getItem(key(id)) === SEMANTIC_LARGE_CANDIDATE.id) return selectedIndex(id, true);
  } catch { /* Storage unavailable or non-desktop renderer. */ }
  return selectedIndex(id, false);
}
export async function resolveSemanticScope(id: string) {
  const scope = activeSemanticScope(id);
  if (!scope.startsWith(LARGE_SCOPE_PREFIX)) return scope;
  const catalog = await fetchModelPackCatalog().catch(() => null);
  const status = catalog?.find(p => p.id === 'visual-semantics-large')?.status;
  if ((status === 'absent' || status === 'error') && activeSemanticScope(id) === scope) {
    selectSemanticModel(id, false);
  }
  return activeSemanticScope(id);
}

export function projectScopes(id: string) {
  return [id, otherSlot(id), LARGE_SCOPE_PREFIX + id, otherSlot(LARGE_SCOPE_PREFIX + id)];
}

export function forgetProjectIndexes(id: string) {
  if (typeof localStorage === 'undefined') return;
  for (const scope of projectScopes(id)) {
    localStorage.removeItem('cc.semanticSlot.' + scope);
    localStorage.removeItem('cc.semanticLocal.' + scope);
    localStorage.removeItem('cc.semanticPolicy.' + scope);
    localStorage.removeItem('cc.semanticFence.' + scope);
    localStorage.removeItem('cc.semanticRebuild.' + scope);
  }
  selectSemanticModel(id, false);
}

export function useActiveSemanticScope(id: string) {
  return useSyncExternalStore(subscribe, () => activeSemanticScope(id));
}
export function selectSemanticModel(id: string, large: boolean) {
  if (large) localStorage.setItem(key(id), SEMANTIC_LARGE_CANDIDATE.id);
  else localStorage.removeItem(key(id));
  notify();
}
export function forgetLargeSelections() {
  for (const name of Object.keys(localStorage)) {
    if (name.startsWith(key(''))) localStorage.removeItem(name);
  }
  notify();
}
