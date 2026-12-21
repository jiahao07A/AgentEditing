import type { EditorCommands } from '../editor/store';
import type { MediaAsset, MediaAssetRelinkPatch } from '../editor/types';

// A new placeholder may still be queued in React. Resolve it after addAsset
// in the reducer, without preflighting against the previous render's document.
export function promoteImport(commands: EditorCommands, id: string, patch: MediaAssetRelinkPatch): void {
  commands.batch([{ type: 'pool.relinkAsset', id, ...patch, importProgress: true }]);
}

export function discardFailedImport(commands: EditorCommands, id: string): void {
  commands.batch([{ type: 'pool.removeAsset', id, importFailed: true }]);
}

export function mergeImportedAsset(commands: EditorCommands, duplicateId: string, master: MediaAsset, fps: number): void {
  commands.batch([{ type: 'pool.canonicalizeAsset', duplicateId, canonicalId: master.id,
    source: mediaAssetRelinkPatch(master, fps) }]);
}

export type UploadedMediaRelinkSource = Pick<
  MediaAsset,
  'src' | 'name' | 'kind' | 'sourceRevision' | 'sourceContentHash'
  | 'sourceSize' | 'sourceModifiedAt' | 'copySourceKey'
>;

/**
 * Copy every source-bound field when swapping a placeholder or relinking a file.
 * `durationFps` is the rate the file was probed at, which the project may have left since.
 */
export function mediaAssetRelinkPatch(asset: MediaAsset, durationFps?: number): MediaAssetRelinkPatch {
  return {
    src: asset.src,
    name: asset.name,
    durationInFrames: asset.durationInFrames,
    ...(durationFps === undefined ? {} : { durationFps }),
    width: asset.width,
    height: asset.height,
    kind: asset.kind,
    sourceRevision: asset.sourceRevision,
    sourceContentHash: asset.sourceContentHash,
    sourceSize: asset.sourceSize,
    sourceModifiedAt: asset.sourceModifiedAt,
    sourceFilename: asset.sourceFilename,
    originalFilePath: asset.originalFilePath,
    copySourceKey: asset.copySourceKey,
  };
}

/** Promote a blob placeholder to the authoritative uploaded master before jobs begin. */
export function uploadedMediaRelinkPatch(
  source: UploadedMediaRelinkSource,
): MediaAssetRelinkPatch {
  return {
    importPending: true,
    ...(source.copySourceKey ? { copySourceKey: source.copySourceKey } : {}),
    src: source.src,
    name: source.name,
    kind: source.kind,
    sourceRevision: source.sourceRevision,
    sourceContentHash: source.sourceContentHash,
    sourceSize: source.sourceSize,
    sourceModifiedAt: source.sourceModifiedAt,
  };
}
