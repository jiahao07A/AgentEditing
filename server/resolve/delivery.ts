import { link, stat, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { readIssuedHandoff } from './receipt.ts';
import { checkHandoff } from './handoff-files.ts';
import { checkDelivery } from './delivery-check.ts';
import { encodeOverlay, openOverlay, planOverlay } from './delivery-overlay.ts';

export interface DeliveryOptions {
  profile: string;
  root: string;
  base: string;
  output: string;
  concurrency?: number;
  signal?: AbortSignal;
  progress?: (done: number, total: number) => void;
}

/** Base must be the same edit with native OGraf clips disabled. */
export async function deliver({ profile, root, base, output, concurrency = 3, signal, progress }: DeliveryOptions) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 6) throw new Error('并发数必须为 1–6');
  if (!output.toLowerCase().endsWith('.mp4') || await stat(output).catch(() => null)) throw new Error('请选择未占用的 MP4 文件名');
  const manifest = await checkHandoff(root, signal, await readIssuedHandoff(profile, root));
  const clips = planOverlay(manifest);
  const { width, height, duration, fps } = manifest;
  const { video, audio, audioHash } = await checkDelivery(resolve(base), manifest, signal, false);
  if (video.color_space !== 'bt709' || video.color_range !== 'tv' || video.color_transfer !== 'bt709') {
    throw new Error('目前仅支持 Rec.709 标准范围 SDR 底片');
  }
  const overlay = await openOverlay(root, manifest, concurrency);
  const partial = output.slice(0, -4) + '.' + randomUUID() + '.partial.mp4';
  try {
    await encodeOverlay(overlay, fps, clips, duration, [
      '-filter_complex_threads', '3', '-threads', '3', '-i', resolve(base),
    ], [
      '-filter_complex', '[1:v]scale=out_color_matrix=bt709,format=yuva420p[fg];[0:v][fg]overlay=shortest=1:alpha=straight[out]',
      '-map', '[out]', '-map', '0:a:0?', '-c:a', 'copy', '-c:v', 'libx264', '-threads', '5',
      '-preset', 'veryfast', '-crf', '15', '-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_trc', 'bt709',
      '-color_primaries', 'bt709', '-color_range', 'tv', '-movflags', '+faststart', resolve(partial),
    ], signal, progress);
  } finally {
    await overlay.close();
  }
  const final = await checkDelivery(partial, manifest, signal);
  if (final.audio !== audio || final.audioHash !== audioHash) throw new Error('合成前后音轨不一致');
  signal?.throwIfAborted();
  // Publish only verified files. link refuses a competing output with the same name.
  await link(partial, output);
  await unlink(partial).catch(() => { /* The verified hard link was already published. */ });
  return { width, height, duration, fps, animations: clips.length, audio };
}
