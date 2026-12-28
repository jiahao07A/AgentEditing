import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { resolveFrameRate } from '../../shared/ograf.ts';
import { atomicWriteFile } from '../../server/plugins/project-store-durable.ts';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { carrier, checkHandoff, isOGrafPathSupported, materializeImport } from '../../server/resolve/handoff-files.ts';
import { animationSourceFile, ografPathIssue, ografPathWarning } from '../../shared/resolve-handoff.ts';
import type { HandoffManifest, HandoffProgress } from '../../shared/resolve-handoff.ts';

import type { ResolveConnection as Connection } from '../../shared/resolve-handoff.ts';
export interface ResolveInstallation { binary: string; script: string; interpreter: string }

export function findResolve(resources: string | undefined, readShortcut: (path: string) => string): ResolveInstallation | null {
  if (process.platform !== 'win32') return null;
  const roots = [join(process.env.ProgramFiles ?? 'C:/Program Files', 'Blackmagic Design', 'DaVinci Resolve')];
  try {
    const link = join(process.env.ProgramData ?? 'C:/ProgramData', 'Microsoft/Windows/Start Menu/Programs',
      'Blackmagic Design/DaVinci Resolve/DaVinci Resolve.lnk');
    const target = readShortcut(link);
    if (/[/\\]Resolve\.exe$/i.test(target)) roots.push(dirname(target));
  } catch { /* The standard installation does not need the optional shortcut. */ }
  const script = join(resources ?? join(process.cwd(), 'desktop/resolve'), 'assemble.lua');
  for (const root of roots) {
    const binary = join(root, 'Resolve.exe');
    const interpreter = join(root, 'fuscript.exe');
    if ([binary, interpreter, script].every(file => existsSync(file))) return { binary, interpreter, script };
  }
  return null;
}

function invoke(app: ResolveInstallation, signal: AbortSignal, work?: string, data?: Record<string, string>,
  progress?: (event: string) => void): Promise<string[]> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(app.interpreter, ['-l', 'lua', app.script], {
      windowsHide: true, cwd: work ?? dirname(app.script), signal, timeout: work ? 180000 : 7000,
      env: { ...process.env, AE_RESUME_PROJECT: undefined, AE_RESUME_TIMELINE: undefined,
        AE_SAVED: undefined, AE_MOUNTED: undefined, AE_DIRECT: '0', ...data, AE_RESOLVE_MODE: work ? 'assemble' : 'inspect' },
    });
    let pending = '';
    const events: string[] = [];
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = (pending + chunk).split(/\r?\n/);
      pending = lines.pop() ?? '';
      for (const line of lines) if (line.startsWith('AE|')) {
        events.push(line.slice(3));
        progress?.(line.slice(3));
      }
    });
    child.stderr.resume();
    // On abort, wait for the script and its stdout to close before releasing
    // the job lock. A final checkpoint may still be buffered.
    let failure: Error | undefined;
    child.once('error', error => { failure = error; });
    child.once('close', code => {
      if (failure || code !== 0) reject(failure ?? new Error('达芬奇脚本中断或超时'));
      else resolve(events);
    });
  });
}

export async function inspectResolve(app: ResolveInstallation | null, signal: AbortSignal, direct = false): Promise<Connection> {
  if (!app) return 'missing';
  const last = (await invoke(app, signal, undefined, { AE_DIRECT: direct ? '1' : '0' })).at(-1);
  if (last === 'busy' || last === 'ready' || last === 'rendering' || last === 'unsupported') return last;
  return last === 'offline' ? 'offline' : 'unavailable';
}

/** Only poll the script server we just launched. A cold start can exceed
 * fuscript's timeout. Never retry an import or launch a second instance. */
export async function waitForResolveStartup(probe: () => Promise<Connection>, signal: AbortSignal, interval = 2500) {
  const deadline = performance.now() + 60000;
  for (let i = 0; i < 24 && performance.now() < deadline; i++) {
    await delay(interval, undefined, { signal });
    const status = await probe().catch(() => 'unavailable' as const);
    signal.throwIfAborted();
    if (status !== 'offline' && status !== 'unavailable') return status;
  }
  return 'unavailable' as const;
}

export class AssemblyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

interface Checkpoint {
  project: string;
  projectId: string;
  timelineId: string;
  saved: number;
  mounted: number;
  origin: number;
  locks: string;
}

// A package is portable, a resume permission is not. Bind it to the local
// profile, the exact issued manifest and its current location. Never trust a
// checkpoint shipped inside the package, or switch the active Resolve project.
function checkpointFile(profile: string, root: string, issued: HandoffManifest) {
  const digest = createHash('sha256').update(JSON.stringify([root, issued])).digest('hex');
  return join(profile, 'resolve-handoffs', digest + '.checkpoint');
}

async function readCheckpoint(file: string, total: number): Promise<Checkpoint | undefined> {
  try {
    const value: Checkpoint = JSON.parse(await readFile(file, 'utf8'));
    if (value && typeof value.project === 'string' && !/[\r\n]/.test(value.project)
      && [value.projectId, value.timelineId].every(id => typeof id === 'string' && /^[\w-]{1,128}$/.test(id))
      && [value.saved, value.mounted].every(Number.isSafeInteger)
      && Number.isSafeInteger(value.origin) && typeof value.locks === 'string' && /^[01]*$/.test(value.locks)
      && value.saved >= 0 && value.saved <= value.mounted && value.mounted <= total) return value;
  } catch { /* No trusted recovery state. Never infer it from the open project. */ }
  return undefined;
}

export function mediaPlan(root: string, manifest: HandoffManifest) {
  // Match explicitly positioned tracks before any embedded audio with no assigned track.
  return [...manifest.media].sort((a, b) => b.track - a.track).map(item => {
    const file = 'link' in item.source ? manifest.links[item.source.link].path
      : 'design' in item.source ? join(root, animationSourceFile(item.source))
      : join(root, 'fallback', 'mg-' + item.source.fallback + '.mov');
    if (/[\t\r\n]/.test(file)) throw new AssemblyError('verification_failed', '媒体路径含有无效字符');
    // Both direct sources and per-clip fallback MOVs carry transparent animation.
    const kind = 'link' in item.source ? item.kind : 'animation';
    return [kind, item.track, item.start, item.length, item.sourceIn, Number(item.enabled), file].join('\t');
  }).join('\n');
}

export async function assembleResolve(app: ResolveInstallation, root: string, issued: HandoffManifest,
  signal: AbortSignal, progress: (event: HandoffProgress) => void, profile?: string,
  confirmResume?: (project: string) => Promise<boolean>) {
  const manifest = await checkHandoff(root, signal, issued);
  const { clips, tracks, duration, fps, width, height } = manifest;
  if (clips.length && !isOGrafPathSupported(root)) throw new AssemblyError(ografPathIssue, ografPathWarning);
  const label = resolveFrameRate(fps);
  if (!label) throw new AssemblyError('unsupported', '当前帧率无法自动装配到达芬奇');
  const file = profile && checkpointFile(profile, root, issued);
  const previous = file && confirmResume ? await readCheckpoint(file, clips.length) : undefined;
  signal.throwIfAborted();
  progress({ phase: 'connect', done: 0, total: 1 });
  const direct = manifest.direct ? '1' : '0';
  let status = await inspectResolve(app, signal, manifest.direct);
  if (status === 'offline') {
    signal.throwIfAborted();
    const child = spawn(app.binary, [], { detached: true, stdio: 'ignore', windowsHide: false });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
    status = await waitForResolveStartup(() => inspectResolve(app, signal, manifest.direct), signal);
  }
  let resume: Checkpoint | undefined;
  if (status === 'busy' && previous && confirmResume) {
    const matched = await invoke(app, signal, undefined, {
      AE_RESUME_PROJECT: previous.projectId, AE_RESUME_TIMELINE: previous.timelineId, AE_DIRECT: direct,
    });
    if (matched.at(-1) === 'ready') {
      if (!await confirmResume(previous.project)) throw new AssemblyError('cancelled', '已取消续装');
      resume = previous;
    }
  }
  if (!resume && status !== 'ready') {
    throw new AssemblyError(status, '达芬奇无法新建工程：' + status);
  }
  signal.throwIfAborted();
  const work = await mkdtemp(join(root, 'import-'));
  // Recheck after startup, user confirmation or an IPC delay, before writing derived files.
  await checkHandoff(root, signal, issued);
  await materializeImport(root, work, manifest);
  const save = (name: string, data: string) => writeFile(join(work, name), data, { flag: 'wx', signal });
  const designs = new Map(manifest.designs.map(design => [design.key, design.duration]));
  await save('clips.tsv', clips.map(c =>
    [c.lane, c.start, c.length, c.sourceIn, c.key, designs.get(c.key)].join('\t')).join('\n'));
  await save('media.tsv', mediaPlan(root, manifest));
  await save('locks.tsv', tracks.filter(t => t.locked).map(t =>
    t.lane > 0 ? 'video\t' + (t.lane + 1) : 'audio\t' + -t.lane).join('\n'));
  const project = resume?.project ?? manifest.title.slice(0, 48) + '-AE-' + randomUUID().slice(0, 8);
  await save('locations.txt', [work.replaceAll('\\', '/'), project, join(root, carrier), join(root, 'motion') + '/'].join('\n'));

  let checkpoint = resume;
  let created = !!resume;
  let writes = Promise.resolve();
  let storageFailed = false;
  function persist(value: Checkpoint | null) {
    if (!file) return;
    const body = JSON.stringify(value);
    writes = writes.then(() => atomicWriteFile(file, body)).catch(() => { storageFailed = true; });
  }
  try {
    const events = await invoke(app, signal, work, {
      AE_EXPECTED: String(clips.length), AE_DURATION: String(duration), AE_MEDIA: String(manifest.media.length), AE_DIRECT: direct,
      AE_FPS: label, AE_WIDTH: String(width), AE_HEIGHT: String(height),
      ...(resume ? {
        AE_RESUME_PROJECT: resume.projectId, AE_RESUME_TIMELINE: resume.timelineId,
        AE_ORIGIN: String(resume.origin), AE_LOCKS: resume.locks,
        AE_SAVED: String(resume.saved), AE_MOUNTED: String(resume.mounted),
      } : {}),
    }, event => {
      if (event === 'created') created = true;
      if (event === 'import') progress({ phase: 'import', done: 0, total: 1 });
      const saved = /^checkpoint\|([\w-]+)\|([\w-]+)\|(\d+)\|(-?\d+)\|([01]*)$/.exec(event);
      if (saved) {
        const count = Number(saved[3]);
        checkpoint = { project, projectId: saved[1], timelineId: saved[2], saved: count, mounted: count,
          origin: Number(saved[4]), locks: saved[5] };
        persist(checkpoint);
      }
      if (event.startsWith('mount|')) {
        const done = Number(event.split('|')[1]);
        if (checkpoint) checkpoint.mounted = done;
        progress({ phase: 'mount', done, total: clips.length });
      }
      if (event === 'verify') progress({ phase: 'verify', done: 0, total: 1 });
    });
    if (events.at(-1) !== 'complete' || !events.includes('verify') || checkpoint?.saved !== clips.length) {
      throw new Error(events.at(-1) ?? '无应答');
    }
    persist(null);
    await writes;
    progress({ phase: 'verify', done: 1, total: 1 });
    // GetLeftOffset alone cannot prove the source end of a retimed clip.
    // Keep the imported project available and explicitly require review.
    const reviewRetimes = manifest.media.some(item => item.playbackRate !== 1
      || Math.abs(item.sourceOut - item.sourceIn - item.length) > 1);
    return { project, reviewRetimes, drt: !events.includes('drt-failed') && existsSync(join(work, 'timeline.drt')) };
  } catch (error) {
    if (checkpoint) persist(checkpoint);
    await writes;
    const detail = signal.aborted ? '已取消' : error instanceof Error ? error.message : '脚本无应答';
    const partial = created ? '。请检查工程 ' + project : '';
    const hint = checkpoint && file && !storageFailed
      ? '。已保存 ' + checkpoint.saved + '/' + clips.length + ' 段。保持该时间线打开，重新选择原交接包可检查能否续装。' : '';
    throw new AssemblyError(signal.aborted ? 'cancelled' : 'verification_failed', '达芬奇未完成装配：' + detail + partial + hint);
  }
}
