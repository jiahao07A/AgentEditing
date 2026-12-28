import { preserveTimelinePoolIdentity, removeAssetsFromTimeline, usedMediaAssetIds } from './mediaAssetUsage.js';
import type { MediaAsset, MediaFolder, ProjectDoc } from './types.js';

export function liftMediaFolder(doc: ProjectDoc, id: string): ProjectDoc {
  const target = doc.mediaFolders.find(folder => folder.id === id);
  if (!target) return doc;
  const parentId = target.parentId;
  const names = new Set(doc.mediaFolders.filter(folder =>
    folder.id !== id && folder.parentId === parentId).map(folder => folder.name));
  const mediaFolders = doc.mediaFolders.filter(folder => folder.id !== id).map(folder => {
    if (folder.parentId !== id) return folder;
    let name = folder.name;
    for (let n = 2; names.has(name); n++) name = `${folder.name} (${n})`;
    names.add(name);
    return { ...folder, name, parentId };
  });
  const assets = doc.assets.map(asset => asset.folderId === id ? { ...asset, folderId: parentId } : asset);
  return { ...doc, mediaFolders, assets };
}

export interface FolderScope {
  folderIds: readonly string[];
  assetIds: readonly string[];
  usedIds: readonly string[];
}

export type FolderDeletion = { mode: 'lift' } | { mode: 'remove'; scope: FolderScope };

export function folderScope(
  id: string, folders: readonly MediaFolder[], assets: readonly MediaAsset[], used: ReadonlySet<string>,
): FolderScope {
  const children = new Map<string, string[]>();
  for (const folder of folders) {
    if (!folder.parentId) continue;
    const siblings = children.get(folder.parentId) ?? [];
    siblings.push(folder.id);
    children.set(folder.parentId, siblings);
  }
  const tree = new Set([id]);
  for (const parent of tree) {
    for (const child of children.get(parent) ?? []) tree.add(child);
  }
  const assetIds = assets.filter(asset => asset.folderId && tree.has(asset.folderId)).map(asset => asset.id);
  return { folderIds: [...tree], assetIds, usedIds: assetIds.filter(key => used.has(key)) };
}

export function removeMediaFolder(doc: ProjectDoc, id: string, expected: FolderScope): ProjectDoc {
  if (!doc.mediaFolders.some(folder => folder.id === id)) return doc;
  const scope = folderScope(id, doc.mediaFolders, doc.assets, usedMediaAssetIds(doc));
  // A queued import or timeline edit must not expand an already confirmed deletion.
  for (const key of ['folderIds', 'assetIds', 'usedIds'] as const) {
    if (scope[key].length !== expected[key].length || scope[key].some((value, i) => value !== expected[key][i])) return doc;
  }
  const folders = new Set(scope.folderIds);
  const ids = new Set(scope.assetIds);
  const sources = new Set(doc.assets.filter(asset => ids.has(asset.id)).map(asset => asset.src));
  const timelines = scope.usedIds.length
    ? doc.timelines.map(timeline => removeAssetsFromTimeline(timeline, ids, doc.assets))
    : doc.timelines;
  for (const [index, timeline] of timelines.entries()) {
    const original = doc.timelines[index];
    if (original === timeline) continue;
    const retained = new Set(timeline.items);
    if (original.items.some(item => original.tracks?.[item.track]?.locked && !retained.has(item))) return doc;
    if (original.multicamGroups?.some(group => group.angles.some(angle =>
      original.tracks?.[angle.source.track]?.locked && !timeline.multicamGroups?.includes(group)))) return doc;
  }
  return {
    ...doc, timelines: timelines.map(timeline => preserveTimelinePoolIdentity(timeline, doc.assets, sources)),
    mediaFolders: doc.mediaFolders.filter(folder => !folders.has(folder.id)),
    assets: doc.assets.filter(asset => !ids.has(asset.id)),
  };
}
