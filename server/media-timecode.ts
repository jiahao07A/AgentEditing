// Embedded start timecode of a media file, read with the bundled ffprobe.
//
// NLEs conform an interchange file against the timecode a camera wrote into
// the media: DaVinci Resolve reports a clip "not found" when an FCPXML asset
// says it starts at 0 but the file starts at, say, 10:00:00:00. ffprobe exposes
// that start as tags.timecode on the video stream and on the QuickTime/MP4
// tmcd data stream, on the format for MXF, as TIMECODE on a Matroska/WebM
// stream (the alpha proxy), and as time_reference (samples since midnight) for
// Broadcast WAV.
import type { ExportMediaStart, ExportMediaStreams } from '../shared/export-media-sources.ts';
import { ffprobeBin } from './media-binaries.ts';
import { spawnMediaProcess } from './media-process.ts';

const PROBE_TIMEOUT_MS = 10_000;
const MAX_PROBE_OUTPUT = 64 * 1024;
/** Stills never carry a start timecode; skip the process spawn. */
const STILL_IMAGE = /\.(?:png|jpe?g|webp|gif|svg|avif|heic|heif|bmp|tiff?)$/i;
/** hh:mm:ss:ff; a ';' or '.' before the frames marks drop-frame, as ffmpeg prints it. */
const TIMECODE_LABEL = /^(\d{1,2}):([0-5]\d):([0-5]\d)([:;.])(\d{2,3})$/;

interface Rate {
  readonly num: number;
  readonly den: number;
}

type ProbeTags = Readonly<Record<string, unknown>>;

interface ProbeStream {
  readonly codec_type?: unknown;
  readonly codec_tag_string?: unknown;
  readonly r_frame_rate?: unknown;
  readonly avg_frame_rate?: unknown;
  readonly sample_rate?: unknown;
  readonly nb_frames?: string;
  readonly width?: number;
  readonly height?: number;
  readonly channels?: number;
  readonly disposition?: { readonly attached_pic?: number };
  readonly tags?: ProbeTags;
}

interface ProbeOutput {
  readonly format?: { readonly tags?: ProbeTags };
  readonly streams?: readonly ProbeStream[];
}

function isPicture(stream: ProbeStream): boolean {
  return stream.codec_type === 'video' && !stream.disposition?.attached_pic;
}

function greatestCommonDivisor(a: number, b: number): number {
  return b === 0 ? a : greatestCommonDivisor(b, a % b);
}

/** "30000/1001" → {30000, 1001}, reduced ("12800/512" → 25/1); null for 0/0 or junk. */
export function parseFrameRate(value: unknown): Rate | null {
  const match = typeof value === 'string' ? /^(\d+)(?:\/(\d+))?$/.exec(value.trim()) : null;
  if (!match) return null;
  const num = Number(match[1]);
  const den = Number(match[2] ?? 1);
  if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || num <= 0 || den <= 0) return null;
  const divisor = greatestCommonDivisor(num, den);
  return { num: num / divisor, den: den / divisor };
}

/**
 * A SMPTE label at its frame rate → exact start. Drop-frame (29.97/59.94) skips
 * frame numbers 0-1 (0-3 at 59.94) of every minute except each tenth, so
 * 01:00:00;00 is frame 107892, i.e. 107892 × 1001/30000 s. Zero starts return
 * null: an asset starting at 0 is what the exporter writes already.
 */
export function timecodeStart(label: string, rate: Rate | null): ExportMediaStart | null {
  const match = TIMECODE_LABEL.exec(label.trim());
  if (!match || !rate) return null;
  const [hours, minutes, seconds, frame] = [match[1], match[2], match[3], match[5]].map(Number) as [number, number, number, number];
  const nominal = Math.round(rate.num / rate.den);
  if (nominal <= 0 || frame >= nominal) return null;
  const dropFrame = match[4] !== ':';
  let frames = ((hours * 60 + minutes) * 60 + seconds) * nominal + frame;
  if (dropFrame) {
    if (nominal % 30 !== 0) return null;
    const totalMinutes = hours * 60 + minutes;
    frames -= (nominal / 15) * (totalMinutes - Math.floor(totalMinutes / 10));
  }
  if (frames <= 0) return null;
  return { value: frames * rate.den, timescale: rate.num, timecode: label.trim(), dropFrame };
}

/** The `timecode` tag: lowercase from MOV/MP4/MXF, `TIMECODE` from Matroska/WebM. */
function timecodeLabel(tags: ProbeTags | undefined): string | null {
  const label = Object.entries(tags ?? {}).find(([key]) => key.toLowerCase() === 'timecode')?.[1];
  return typeof label === 'string' && label.trim() ? label : null;
}

/** The start ffprobe reported: video stream, then tmcd/data stream, then format timecode, then BWF. */
export function mediaStartFromProbe(probe: ProbeOutput): ExportMediaStart | null {
  const streams = Array.isArray(probe.streams) ? probe.streams : [];
  const video = streams.find(isPicture);
  const videoRate = parseFrameRate(video?.r_frame_rate) ?? parseFrameRate(video?.avg_frame_rate);
  const videoLabel = timecodeLabel(video?.tags);
  const data = streams.filter((stream) => stream.codec_type === 'data');
  const timecodeTracks = data.filter((stream) => stream.codec_tag_string === 'tmcd');
  // The picture can lose frames without changing the rate of its timecode track.
  const track = timecodeTracks.length === 1 ? timecodeTracks[0] : undefined;
  const trackRate = parseFrameRate(track?.avg_frame_rate) ?? parseFrameRate(track?.r_frame_rate);
  const videoTimecodeRate = videoLabel === timecodeLabel(track?.tags) ? trackRate ?? videoRate : videoRate;
  const labels: Array<{ label: string | null; rate: Rate | null }> = [
    { label: videoLabel, rate: videoTimecodeRate },
    ...data.map((stream) => ({
      label: timecodeLabel(stream.tags),
      rate: (stream === track ? trackRate : null)
        ?? videoRate ?? parseFrameRate(stream.avg_frame_rate) ?? parseFrameRate(stream.r_frame_rate),
    })),
    { label: timecodeLabel(probe.format?.tags), rate: videoRate },
  ];
  for (const { label, rate } of labels) {
    const start = label ? timecodeStart(label, rate) : null;
    if (start) return start;
  }
  const reference = probe.format?.tags?.time_reference;
  const sampleRate = Number(streams.find((stream) => stream.codec_type === 'audio')?.sample_rate);
  const samples = typeof reference === 'string' && /^\d+$/.test(reference) ? Number(reference) : 0;
  return Number.isSafeInteger(samples) && samples > 0 && Number.isSafeInteger(sampleRate) && sampleRate > 0
    ? { value: samples, timescale: sampleRate, dropFrame: false }
    : null;
}

function runProbe(path: string, signal?: AbortSignal): Promise<string> {
  const deferred = Promise.withResolvers<string>();
  const child = spawnMediaProcess(ffprobeBin(), [
    '-v', 'error', '-print_format', 'json',
    '-show_entries',
    'format_tags=timecode,time_reference:stream=codec_type,codec_tag_string,r_frame_rate,avg_frame_rate,sample_rate,width,height,channels,nb_frames:stream_disposition=attached_pic:stream_tags=timecode',
    path,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const chunks: Buffer[] = [];
  let size = 0;
  const stop = () => { child.kill('SIGKILL'); };
  const timer = setTimeout(stop, PROBE_TIMEOUT_MS);
  signal?.addEventListener('abort', stop, { once: true });
  child.once('close', () => signal?.removeEventListener('abort', stop));
  child.stdout.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size <= MAX_PROBE_OUTPUT) chunks.push(chunk);
  });
  child.stderr.resume();
  child.once('error', (error) => {
    clearTimeout(timer);
    deferred.reject(error);
  });
  child.once('close', (code) => {
    clearTimeout(timer);
    if (code !== 0) deferred.reject(new Error(`ffprobe exited ${code ?? 'on a signal'}`));
    else if (size > MAX_PROBE_OUTPUT) deferred.reject(new Error('ffprobe output too large'));
    else deferred.resolve(Buffer.concat(chunks).toString('utf8'));
  });
  return deferred.promise;
}

export interface ExportMediaProbe {
  start: ExportMediaStart | null;
  streams?: ExportMediaStreams;
  videoFrames?: number;
  unverified?: boolean;
}

/** One ffprobe process supplies both the clock and stream metadata. */
export async function probeExportMedia(path: string, signal?: AbortSignal): Promise<ExportMediaProbe> {
  signal?.throwIfAborted();
  if (STILL_IMAGE.test(path)) return { start: null };
  const probe = JSON.parse(await runProbe(path, signal)) as ProbeOutput;
  const streams = probe.streams ?? [];
  const picture = streams.find(isPicture);
  const rate = parseFrameRate(picture?.r_frame_rate) ?? parseFrameRate(picture?.avg_frame_rate);
  const video = picture?.width && picture.height
    ? { width: picture.width, height: picture.height, rate: rate ?? undefined } : undefined;
  const audio = streams.filter(stream => stream.codec_type === 'audio');
  const channels = audio.reduce((sum, stream) => sum + (stream.channels ?? 0), 0);
  const sampleRate = Number(audio[0]?.sample_rate);
  const start = mediaStartFromProbe(probe);
  const label = timecodeLabel(picture?.tags) ?? timecodeLabel(probe.format?.tags)
    ?? streams.map(stream => timecodeLabel(stream.tags)).find(Boolean);
  const unknownClock = !start && !!label && !/^00:00:00[:;.]00$/.test(label);
  return {
    start,
    videoFrames: picture?.nb_frames ? Number(picture.nb_frames) : undefined,
    unverified: unknownClock || (!!picture && (!video || !rate)) || (!video && !audio.length),
    streams: video || audio.length ? {
      video,
      audio: audio.length ? {
        sources: audio.length,
        channels: audio.every(stream => stream.channels) ? channels : undefined,
        sampleRate: audio.every(stream => Number(stream.sample_rate) === sampleRate) && sampleRate > 0
          ? sampleRate : undefined,
      } : undefined,
    } : undefined,
  };
}

export async function probeMediaStart(path: string): Promise<ExportMediaStart | null> {
  return (await probeExportMedia(path)).start;
}
