import { app, type BrowserWindow } from 'electron';
import { join } from 'node:path';
import { mkdtemp, stat } from 'node:fs/promises';
import { createExportDirectoryGrant } from '../../server/export-destinations.ts';
import { checkHandoff } from '../../server/resolve/handoff-files.ts';
import { readIssuedHandoff } from '../../server/resolve/receipt.ts';
import type { HandoffResult, ResolveRequest } from '../../shared/resolve-handoff.ts';

/** Exercise the real preload and worker without invoking or starting Resolve. */
export async function smokeResolveHandoff(win: BrowserWindow) {
  const profile = app.getPath('userData');
  const root = await mkdtemp(join(profile, 'OGraf test-'));
  const { grantId } = createExportDirectoryGrant(root);
  const request: ResolveRequest = {
    grantId, title: '交接检查', openInResolve: false,
    state: { width: 320, height: 180, fps: 30, selectedId: null, items: [{
      id: 'smoke', name: 'smoke', kind: 'motion-graphic', track: 'V1', startFrame: 0,
      durationInFrames: 40, designDurationInFrames: 481, srcInFrame: 220,
      code: 'const Title=({item})=><div>{useCurrentFrame()}</div>',
    }] },
  };
  const mixed = process.env.CC_SMOKE_RENDER === '1';
  if (mixed) {
    request.fallback = true;
    request.state.items.push({ ...request.state.items[0], id: 'fade', fadeInFrames: 4, startFrame: 45 });
  }
  if (app.isPackaged && !(await stat(join(process.resourcesPath, 'assemble.lua'))).isFile()) throw Error('Missing Resolve script');
  const result: HandoffResult = await win.webContents.executeJavaScript(
    `window.openChatCutDesktop.resolveHandoff.run(crypto.randomUUID(),${JSON.stringify(request)},()=>{})`);
  const output = join(root, result.folder);
  const manifest = await checkHandoff(output);
  const issued = await readIssuedHandoff(profile, output);
  if (issued.clips.length !== 1 || manifest.designs.length !== 1 || manifest.clips[0]?.sourceIn !== 220
    || manifest.fallback.length !== Number(mixed) || result.rendered !== Number(mixed) || result.project) {
    throw Error('Unexpected OGraf smoke output');
  }
  if (mixed) console.log('[smoke] OGraf mixed ProRes 4444 fallback ok');
  console.log('[smoke] OGraf native package, receipt, carrier and source window ok');
  if (mixed) {
    const direct = { ...request, direct: true };
    const prepared: HandoffResult = await win.webContents.executeJavaScript(
      `window.openChatCutDesktop.resolveHandoff.run(crypto.randomUUID(),${JSON.stringify(direct)},()=>{})`);
    const directory = join(root, prepared.folder);
    const handoff = await checkHandoff(directory, undefined, await readIssuedHandoff(profile, directory));
    const source = handoff.media.find(item => item.id === 'smoke')?.source;
    if (prepared.native || prepared.project || prepared.rendered !== 2 || !handoff.direct
      || handoff.clips.length || handoff.media.length !== 2 || handoff.fallback.length !== 1
      || !source || !('design' in source) || source.offset !== 220) {
      throw Error('Unexpected direct Resolve handoff');
    }
    console.log('[smoke] Resolve direct alpha media, fallback and receipt ok');
  }
}
