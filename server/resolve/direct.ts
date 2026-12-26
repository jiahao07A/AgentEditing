import { join } from 'node:path';
import { animationSourceFile, type HandoffManifest, type HandoffProgress, type NativeClip } from '../../shared/resolve-handoff.ts';
import { ografFrameRate } from '../../shared/ograf.ts';
import { encodeOverlay, openOverlay } from './delivery-overlay.ts';
import { verifyTransparentMovie } from './fallback.ts';
import { fileDigest } from './handoff-files.ts';

interface SourceRange {
  design: string;
  offset: number;
  end: number;
  clips: NativeClip[];
}

// Work in source time, independent of edit order, track and repetitions.
// Keep continuous handles on dense designs. A few trims of a long design
// must never require rendering hours of unused material between them.
export function sourceRanges(clips: NativeClip[]) {
  const groups = new Map<string, NativeClip[]>();
  for (const clip of clips) {
    const group = groups.get(clip.key) ?? [];
    group.push(clip);
    groups.set(clip.key, group);
  }
  const ranges: SourceRange[] = [];
  for (const [design, items] of groups) {
    items.sort((a, b) => a.sourceIn - b.sourceIn);
    const runs: SourceRange[] = [];
    for (const clip of items) {
      const last = runs.at(-1);
      const end = clip.sourceIn + clip.length;
      if (last && clip.sourceIn <= last.end) {
        last.end = Math.max(last.end, end);
        last.clips.push(clip);
      } else {
        runs.push({ design, offset: clip.sourceIn, end, clips: [clip] });
      }
    }
    const offset = runs[0].offset;
    const end = runs.at(-1)!.end;
    const used = runs.reduce((total, run) => total + run.end - run.offset, 0);
    if (end - offset <= used * 2) ranges.push({ design, offset, end, clips: items });
    else ranges.push(...runs);
  }
  return ranges;
}

export async function prepareDirectSources(root: string, manifest: HandoffManifest, clips: NativeClip[],
  signal: AbortSignal, progress: (event: HandoffProgress) => void) {
  const sources = new Map<string, { design: string; offset: number }>();
  const ranges = sourceRanges(clips);
  if (!ranges.length) return sources;
  const { width, height, fps } = manifest;
  const rate = ografFrameRate(fps);
  const total = ranges.reduce((sum, r) => sum + r.end - r.offset, 0);
  let completed = 0;
  let last = 0;
  progress({ phase: 'prepare', done: 0, total });
  signal.throwIfAborted();
  const overlay = await openOverlay(root, manifest, 3);
  try {
    for (const range of ranges) {
      signal.throwIfAborted();
      const { design, offset, end } = range;
      const length = end - offset;
      const file = animationSourceFile(range);
      const output = join(root, file);
      const window = { ...range.clips[0], start: 0, sourceIn: offset, length };
      await encodeOverlay(overlay, fps, [window], length, ['-filter_threads', '3'], [
        '-an', '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuva444p10le',
        '-c:v', 'prores_ks', '-threads', '5', '-profile:v', '4', '-qscale:v', '7', '-alpha_bits', '16',
        '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv', output,
      ], signal, done => {
        if (done !== length && Date.now() - last < 350) return;
        last = Date.now();
        progress({ phase: 'prepare', done: completed + done, total });
      });
      await verifyTransparentMovie(output, width, height, length, rate.numerator / rate.denominator, signal);
      manifest.files[file] = await fileDigest(output, signal);
      for (const clip of range.clips) sources.set(clip.id, { design, offset });
      completed += length;
    }
  } finally {
    await overlay.close();
  }
  return sources;
}
