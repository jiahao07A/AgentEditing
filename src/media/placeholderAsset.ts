import { createMediaSourceRevision } from '../editor/mediaSourceRevision';
import type { MediaAsset } from '../editor/types';
import { importSources } from './importOptions';
import type { PreparedMediaImport } from './upload';

export function placeholderAsset(prepared: PreparedMediaImport, blobUrl: string): MediaAsset {
  const { id, kind, meta, originalFilePath, sourceFilename, sourceModifiedAt, sourceSize } = prepared;
  return {
    id,
    name: sourceFilename,
    sourceFilename,
    originalFilePath,
    copySourceKey: importSources.get(prepared.file)?.copySourceKey,
    kind,
    src: blobUrl,
    importPending: true,
    durationInFrames: meta.durationInFrames,
    sourceRevision: createMediaSourceRevision({
      src: `file:${sourceFilename}`,
      name: sourceFilename,
      kind,
      sourceSize,
      sourceModifiedAt,
      durationInFrames: meta.durationInFrames,
      width: meta.width,
      height: meta.height,
    }),
    sourceSize,
    sourceModifiedAt,
    width: meta.width,
    height: meta.height,
  };
}
