import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';

export function createNormalizeTempPath(
  outputPath: string,
  createId: () => string = randomUUID,
): string {
  const outputName = basename(outputPath, extname(outputPath));
  return join(dirname(outputPath), `.${outputName}.norm-${createId()}.tmp.mp4`);
}

export function resolveNormalizeOutputPath(inputPath: string): string {
  const inputName = basename(inputPath);
  const stem = basename(inputName, extname(inputName));
  return join(dirname(inputPath), `${stem}.mp4`);
}

type ResolveRealpath = (path: string) => Promise<string>;

function normalizeFilesystemIdentity(path: string, platform: NodeJS.Platform): string {
  if (platform === 'darwin' || platform === 'win32') {
    return path.normalize('NFC').toLowerCase();
  }
  return path;
}

export async function resolveNormalizeTargetKey(
  outputPath: string,
  platform: NodeJS.Platform = process.platform,
  resolveRealpath: ResolveRealpath = realpath,
): Promise<string> {
  let targetIdentity: string;
  try {
    targetIdentity = await resolveRealpath(outputPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parentIdentity = await resolveRealpath(dirname(outputPath));
    targetIdentity = join(parentIdentity, basename(outputPath));
  }
  return normalizeFilesystemIdentity(targetIdentity, platform);
}
