import { hashImportFile } from './import-hash.ts';
import { statSync } from 'node:fs';
import { checkBins, emptyBins, type SharedBins } from '../shared/shared-bins.ts';
import { initializeSqliteProjectStore, readSharedCatalog, replaceSharedCatalog, uploadStampLookup } from './storage/sqlite-store.ts';
import { mediaFileStamp } from './storage/relocated-media.ts';
import { enqueueUploadMutation, uploadMutationKey, resolveUploadFile, resolveUploadReference, uploadNameOfSource, UploadInUseError } from './media-dir.ts';
import { derivedFamilyMutationKey, possibleMediaOriginal } from '../shared/derived-media.ts';

function catalog() {
  const value = readSharedCatalog();
  const bins = value === undefined ? emptyBins() : (value as SharedBins);
  checkBins(bins);
  return bins;
}

function filename(src: string) {
  const name = uploadNameOfSource(src);
  if (!name) throw Error('素材地址无效');
  return name;
}

function inspect(src: string, lookup: ReturnType<typeof uploadStampLookup>) {
  const name = filename(src);
  const path = resolveUploadFile(name);
  if (!path) return null;
  try {
    const stat = statSync(path, { bigint: true });
    if (!stat.isFile()) return null;
    const physical = mediaFileStamp(stat);
    const reference = !!resolveUploadReference(name);
    return { stamp: reference ? physical : lookup(name, physical), reference };
  } catch {
    return null;
  }
}

// Called inside the same upload queue used by registration. Archive is reversible.
export async function assertNotShared(name: string) {
  await initializeSqliteProjectStore();
  const key = uploadMutationKey(name);
  if (catalog().sources.some((s) => {
    const source = uploadMutationKey(filename(s.asset.src));
    return source === key || possibleMediaOriginal(source, key);
  })) throw new UploadInUseError('共享媒体夹仍在使用该原片');
}

export async function sharedBinsRequest(body: Record<string, unknown>) {
  await initializeSqliteProjectStore();
  if (body.action === 'inspect' && Array.isArray(body.srcs)) {
    const lookup = uploadStampLookup();
    return Object.fromEntries(body.srcs.map((src) => [src, inspect(src, lookup)]));
  }
  if (body.action === 'identify' && typeof body.src === 'string') {
    const src = body.src;
    const name = filename(src);
    return enqueueUploadMutation(name, async () => {
      const lookup = uploadStampLookup();
      const status = inspect(src, lookup);
      const path = resolveUploadFile(name);
      if (!status || !path) throw Error('找不到要核对的原片');
      const hash = await hashImportFile(path);
      if (inspect(src, lookup)?.stamp !== status.stamp) throw Error('核对时原片已变化');
      return { stamp: status.stamp, hash };
    });
  }
  const before = catalog();
  if (body.action === 'read') return before;
  if (body.action !== 'save') throw Error('未知共享目录操作');
  const next = body.bins as SharedBins;
  checkBins(next);
  if (next.revision !== before.revision) throw Error('共享目录已更新，请刷新后重试');
  const old = new Map(before.sources.map((s) => [s.id, s]));
  const added = next.sources.filter((s) => !old.has(s.id));
  if (next.sources.length !== before.sources.length + added.length) throw Error('请改用归档');
  for (const source of next.sources) {
    const saved = old.get(source.id);
    if (saved && JSON.stringify(saved) !== JSON.stringify(source)) throw Error('原片版本不可覆盖，请收录新版本');
  }
  // Lock in a consistent order and check the actual files AFTER waiting for prior deletes.
  const names = [...new Set(added.flatMap((s) => {
    const name = uploadMutationKey(filename(s.asset.src));
    return [derivedFamilyMutationKey(name), name];
  }))].sort();
  async function write(index: number): Promise<SharedBins> {
    if (index < names.length) return enqueueUploadMutation(names[index]!, () => write(index + 1));
    const lookup = uploadStampLookup();
    for (const source of added) {
      const status = inspect(source.asset.src, lookup);
      if (!status) throw Error('原片离线，请重连后收录');
      Object.assign(source, status);
    }
    const result = { ...next, revision: before.revision + 1 };
    replaceSharedCatalog(before.revision, result);
    return result;
  }
  return write(0);
}
