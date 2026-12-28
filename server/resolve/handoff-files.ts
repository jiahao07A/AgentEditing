import { checkLinkedMedia } from './linked-media.ts';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { animationSourceFile, type HandoffManifest } from '../../shared/resolve-handoff.ts';

export const carrier = 'support/ae-carrier.mp4';

// Resolve Studio 21 on Windows can import a Fusion comp and report valid
// loader fields even when it cannot render the OGraf from a Unicode path.
export function isOGrafPathSupported(path: string) {
  return /^[ -~]+$/.test(path);
}

export function composition(key: string, frames: number, width: number, height: number, directory?: string) {
  const file = key + '.ograf';
  const path = (directory ? join(directory, 'motion') + sep : '../motion/').replaceAll('\\', '/');
  const end = frames - 1;
  return `Composition {
  CurrentTime = 0, GlobalRange = { 0, ${end} }, RenderRange = { 0, ${end} },
  CustomData = { TEMPLATE_ID = ${JSON.stringify(path + file)} },
  Tools = {
    Template = OGrafLoader {
      CustomData = { Path = { Map = { ["Setting:"] = ${JSON.stringify(path)} } } },
      Inputs = {
        GlobalOut = Input { Value = ${end} },
        Width = Input { Value = ${width} },
        Height = Input { Value = ${height} },
        UseFrameFormatSettings = Input { Value = 1 },
        TemplatePath = Input { Value = "Setting:${file}" }
      }
    },
    MediaOut1 = Saver { Inputs = {
      Index = Input { Value = "0" }, Input = Input { SourceOp = "Template", Source = "Output" }
    } }
  },
  Prefs = { Comp = { Unsorted = { GlobalEnd = ${end} } } }
}\n`;
}

export async function fileDigest(file: string, signal?: AbortSignal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

export async function checkHandoff(root: string, signal?: AbortSignal, issued?: HandoffManifest): Promise<HandoffManifest> {
  const report = JSON.parse(await readFile(join(root, 'report.json'), 'utf8'));
  if (report.ready !== true) throw new Error('交接包尚未完整生成');
  const manifest: HandoffManifest = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
  if (issued && JSON.stringify(manifest) !== JSON.stringify(issued)) throw new Error('交接清单已变化，停止装配');
  await checkResources(root, manifest, signal);
  return manifest;
}

export async function checkResources(root: string, manifest: HandoffManifest, signal?: AbortSignal) {
  if (manifest.version !== 2 || !Array.isArray(manifest.links)) throw new Error('不支持的交接包版本');
  const designs = new Map(manifest.designs.map(d => [d.key, d.duration]));
  const movies = new Set<string>();
  if (manifest.direct && manifest.clips.length) throw new Error('直出工程不能依赖原生动画载体');
  if (!Number.isSafeInteger(manifest.duration) || manifest.duration < 1 || manifest.media.some(item => {
    const src = item.source;
    if (src && 'design' in src) {
      const duration = designs.get(src.design);
      if (!manifest.direct || !duration || item.kind !== 'video' || !item.enabled || item.playbackRate !== 1
        || !Number.isSafeInteger(src.offset) || src.offset < 0 || !Number.isSafeInteger(item.sourceIn)
        || item.sourceOut !== item.sourceIn + item.length || src.offset + item.sourceOut > duration) return true;
      movies.add(animationSourceFile(src));
    }
    return !src || ![item.start, item.length, item.track].every(Number.isSafeInteger)
      || item.length < 1 || item.start < 0 || item.start + item.length > manifest.duration
      || !Number.isFinite(item.sourceOut) || item.sourceOut <= item.sourceIn
      || !Number.isFinite(item.playbackRate) || item.playbackRate <= 0
      || !Number.isFinite(item.sourceIn) || item.sourceIn < 0 || item.track < (item.kind === 'audio' ? 0 : 1)
      || ('link' in src ? !Number.isInteger(src.link) || !manifest.links[src.link]
        : 'design' in src ? false : !manifest.fallback.some(entry => entry.id === item.id && entry.key === src.fallback));
  })) throw new Error('交接清单中的媒体映射无效');
  await checkLinkedMedia(manifest.links, signal);
  const base = await realpath(root);
  if (designs.size !== manifest.designs.length || manifest.clips.some(clip => {
    const duration = designs.get(clip.key);
    return !duration || ![clip.start, clip.sourceIn, clip.length, clip.lane].every(Number.isSafeInteger)
      || clip.lane < 1 || clip.sourceIn < 0 || clip.start < 0 || clip.length <= 0
      || clip.sourceIn + clip.length > duration || clip.start + clip.length > manifest.duration;
  })) throw new Error('动画映射与资源不一致');
  const required = ['project.fcpxml', ...movies, ...manifest.designs.flatMap(({ key }) => {
    if (!/^d1-[a-z0-9]{14}$/.test(key)) throw new Error('无效的动效标识');
    if (manifest.direct) return ['motion/' + key + '.ograf'];
    return ['motion/' + key + '.ograf', 'fusion/' + key + '.comp'];
  })];
  if (manifest.clips.length) required.push(carrier);
  for (const entry of manifest.fallback) {
    if (!/^v2-[a-z0-9]{14}$/.test(entry.key)) throw new Error('无效的渲染标识');
    required.push('fallback/mg-' + entry.key + '.mov');
  }
  for (const file of new Set(required)) {
    signal?.throwIfAborted();
    const path = join(base, file);
    if (!(await lstat(path)).isFile() || await realpath(path) !== path || await fileDigest(path, signal) !== manifest.files[file]) {
      throw new Error('资源校验失败 ' + file);
    }
  }
}

/** Resolve needs absolute URLs. Rebuild derived import files at the current location only. */
export async function materializeImport(root: string, output: string, manifest: HandoffManifest) {
  const bytes = await readFile(join(root, 'project.fcpxml'));
  if (createHash('sha256').update(bytes).digest('hex') !== manifest.files['project.fcpxml']) {
    throw new Error('资源校验失败 project.fcpxml');
  }
  const xml = bytes.toString('utf8');
  const resolved = xml.replace(/src="file:\.\/(support\/ae-carrier\.mp4|fallback\/mg-v2-[a-z0-9]{14}\.mov|direct\/d1-[a-z0-9]{14}-\d+\.mov)"/g,
    (_, relative: string) => 'src="' + pathToFileURL(join(root, relative)).href.replaceAll('&', '&amp;') + '"');
  await writeFile(join(output, 'import.fcpxml'), resolved, { flag: 'wx' });
  if (manifest.direct) return;
  for (const { key, duration } of manifest.designs) {
    await writeFile(join(output, key + '.comp'), composition(key, duration, manifest.width, manifest.height, root), { flag: 'wx' });
  }
}
