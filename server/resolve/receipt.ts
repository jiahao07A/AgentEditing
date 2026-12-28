import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { HandoffManifest } from '../../shared/resolve-handoff.ts';

function receipt(base: string, manifest: HandoffManifest) {
  const hash = createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
  return join(base, 'resolve-handoffs', hash + '.ready');
}

// Only trust manifests issued by this installation/profile. No paths or project data
// are persisted with the receipt. Moving the whole package does not invalidate it.
export async function rememberHandoff(base: string, manifest: HandoffManifest) {
  await mkdir(join(base, 'resolve-handoffs'), { recursive: true });
  await writeFile(receipt(base, manifest), '1');
}

export async function readIssuedHandoff(base: string, root: string): Promise<HandoffManifest> {
  const manifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
  if (await readFile(receipt(base, manifest), 'utf8').catch(() => '') !== '1') {
    throw new Error('交接包并非本机当前配置生成或已被修改，请重新导出');
  }
  return manifest;
}
