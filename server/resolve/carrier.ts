import { unlink } from 'node:fs/promises';
import { ffmpegBin } from '../media-binaries.ts';
import { spawnMediaProcess } from '../media-process.ts';
import { probeExportMedia } from '../media-timecode.ts';
import type { OGrafDesign } from '../../shared/ograf.ts';

async function encode(args: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  const child = spawnMediaProcess(ffmpegBin(), ['-nostdin', '-n', '-v', 'error', ...args],
    { signal, stdio: ['ignore', 'ignore', 'pipe'] });
  let detail = '';
  child.stderr.on('data', chunk => { if (detail.length < 2048) detail += String(chunk); });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('占位视频生成失败 ' + detail)));
  });
}

// A silent black GOP is identical on every iteration. Reuse encoded packets
// so long animations do not require encoding thousands of identical frames.
const groupFrames = 240;
export async function writeCarrier(output: string, design: OGrafDesign, frames: number, signal: AbortSignal) {
  const { canvasWidth: width, canvasHeight: height, rate } = design;
  const loop = frames > groupFrames;
  const seed = loop ? output + '.seed.mp4' : output;
  await encode([
    '-f', 'lavfi', '-i', `color=black:s=${width}x${height}:r=${rate.numerator}/${rate.denominator}`,
    '-an', '-frames:v', String(Math.min(groupFrames, frames)), '-c:v', 'libx264', '-threads', '4',
    '-preset', 'ultrafast', '-g', String(groupFrames), '-bf', '0', '-pix_fmt', 'yuv420p', seed,
  ], signal);
  if (loop) {
    try {
      await encode([
        '-stream_loop', String(Math.ceil(frames / groupFrames) - 1), '-i', seed,
        '-an', '-frames:v', String(frames), '-c:v', 'copy', output,
      ], signal);
    } finally {
      await unlink(seed);
    }
  }
  signal.throwIfAborted();
  const { streams, videoFrames } = await probeExportMedia(output, signal);
  const video = streams?.video;
  if (videoFrames !== frames || streams?.audio || video?.width !== width || video.height !== height || !video.rate
    || video.rate.num * rate.denominator !== video.rate.den * rate.numerator) {
    throw new Error('占位视频帧数、尺寸、帧率或音轨校验失败');
  }
}
