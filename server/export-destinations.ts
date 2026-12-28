import { randomBytes } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';

export interface ExportDirectoryGrantDescriptor {
  readonly grantId: string;
  readonly label: string;
}

interface ExportDirectoryGrant {
  readonly type: 'directory';
  readonly directory: string;
}

interface ExportFileGrant {
  readonly type: 'file';
  readonly directory: string;
  readonly filename: string;
  readonly selectedFile: BigIntStats | null;
}

type ExportDestinationGrant = ExportDirectoryGrant | ExportFileGrant;
const grants = new Map<string, ExportDestinationGrant>();

function replaceControlCharacters(value: string): string {
  let result = '';
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    result += code <= 31 || code === 127 ? '�' : value[index];
  }
  return result;
}

/** Called only by Electron main after its native picker or trusted restore has validated the directory. */
export function createExportDirectoryGrant(directory: string): ExportDirectoryGrantDescriptor {
  if (!isAbsolute(directory)) throw new Error('export directory must be absolute');
  const normalized = resolve(directory);
  const grantId = randomBytes(32).toString('base64url');
  const label = replaceControlCharacters(basename(normalized) || normalized);
  grants.set(grantId, { type: 'directory', directory: normalized });
  return { grantId, label };
}

/** Called only after a trusted native save picker returns this exact filename. */
export async function createExportFileGrant(
  directory: string,
  filename: string,
): Promise<ExportDirectoryGrantDescriptor & { readonly filename: string }> {
  if (!isAbsolute(directory) || !filename || filename === '.' || filename === '..' || basename(filename) !== filename) {
    throw new Error('invalid export file selection');
  }
  const normalized = resolve(directory);
  const selectedFile = await lstat(join(normalized, filename), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const grantId = randomBytes(32).toString('base64url');
  grants.set(grantId, { type: 'file', directory: normalized, filename, selectedFile });
  return { grantId, label: filename, filename };
}

export function resolveExportDirectoryGrant(grantId: string): ExportDirectoryGrant | null {
  const grant = grants.get(grantId);
  return grant?.type === 'directory' ? grant : null;
}

/** Server-side capability lookup. The writable path never crosses into the renderer. */
export function resolveExportDestinationGrant(grantId: string): ExportDestinationGrant | null {
  return grants.get(grantId) ?? null;
}
