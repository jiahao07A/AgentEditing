import type { TimelineItem, TimelineState } from '../../src/editor/types.ts';
import { standaloneMotionGraphicState } from '../../src/export/nleExportPlan.ts';
import { acceptExportSubmission } from '../plugins/export-submission.ts';
import { withExportPermit } from '../plugins/export-runtime.ts';
import { renderClip } from '../plugins/export-rendering.ts';
import { spawnMediaProcess } from '../media-process.ts';
import { ffprobeBin } from '../media-binaries.ts';

export function bakedEffect(item: TimelineItem): string | undefined {
  if (item.zoom || item.transform || item.keyframes || item.filters || item.effects?.length || item.backgroundFill
    || item.fadeInFrames || item.fadeOutFrames) return '含片段级变换、滤镜或淡变';
  return undefined;
}

export async function renderFallback(state: TimelineState, item: TimelineItem, outputLocation: string, signal: AbortSignal, onFrames?: (done: number, total: number) => void) {
  const accepted = await acceptExportSubmission({ state: standaloneMotionGraphicState(state, item) }, { signal });
  try {
    await withExportPermit(() => renderClip({
      state: accepted.plan.state, outputLocation, codec: 'prores', transparent: true, signal, onFrames,
    }), signal);
  } finally {
    await accepted.cleanup();
  }
  await verifyTransparentMovie(outputLocation, state.width, state.height, item.durationInFrames, state.fps, signal, true);
}

export async function verifyTransparentMovie(outputLocation: string, width: number, height: number,
  duration: number, fps: number, signal: AbortSignal, padded = false) {
  signal.throwIfAborted();
  const probe = spawnMediaProcess(ffprobeBin(), [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,pix_fmt,nb_frames,width,height,avg_frame_rate',
    '-of', 'json', outputLocation,
  ], { signal, timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
  let data = '';
  probe.stdout.on('data', chunk => { data += chunk.toString(); });
  probe.stderr.resume();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.once('close', code => code === 0 ? resolve() : reject(new Error('MOV 探测失败')));
  });
  const video = JSON.parse(data).streams?.[0];
  const frames = Number(video?.nb_frames);
  const [n, d] = (video?.avg_frame_rate ?? '').split('/').map(Number);
  const paddedFrames = Math.ceil(Math.max(fps, duration));
  if (video?.codec_name !== 'prores' || !video.pix_fmt?.startsWith('yuva444') || video.width !== width
    || video.height !== height || (frames !== duration && !(padded && frames === paddedFrames))
    || !Number.isFinite(n / d) || Math.abs(n / d - fps) > 0.005) {
    throw new Error('MOV 编码、透明通道、尺寸或帧数不匹配');
  }
}
