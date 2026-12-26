import { spawnMediaProcess } from '../media-process.ts';
import { ffmpegBin, ffprobeBin } from '../media-binaries.ts';
import { ografFrameRate } from '../../shared/ograf.ts';
import type { HandoffManifest } from '../../shared/resolve-handoff.ts';

type Expected = Pick<HandoffManifest, 'width' | 'height' | 'duration' | 'fps' | 'media'>;
type Stream = { codec_type: string; codec_name: string; width: number; height: number;
  sample_rate: string; color_space?: string; color_transfer?: string; color_range?: string; avg_frame_rate: string };

async function run(command: string, args: string[], signal?: AbortSignal) {
  const child = spawnMediaProcess(command, args, { stdio: ['ignore', 'pipe', 'pipe'], signal, timeout: 1800000 });
  let output = '', error = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { error = (error + chunk).slice(-800); });
  await new Promise<void>((accept, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 && !error ? accept() : reject(new Error(error || '媒体校验失败')));
  });
  return output.trim();
}

export function checkTiming(data: string, expected: Expected, audioRate?: number) {
  const { numerator, denominator } = ografFrameRate(expected.fps);
  const frame = denominator / numerator;
  const packets = data.split(/\r?\n/).filter(Boolean).map(line => line.split(',', 2).map(Number));
  if (audioRate === undefined) {
    const pts = packets.map(row => row[0]).sort((a, b) => a - b);
    if (pts.length !== expected.duration || pts.some((v, i) => !Number.isFinite(v) || Math.abs(v - i * frame) > 0.0001)) {
      throw new Error('视频帧数或时间戳不连续');
    }
  } else {
    if (!(audioRate > 0)) throw new Error('音频采样率无效');
    // AAC encoders can prepend one priming packet ending exactly at zero.
    const [first, length] = packets[0] ?? [];
    let cursor = first < 0 && Math.abs(first + length) < 0.00001 ? first : 0;
    for (const [pts, length] of packets) {
      if (!Number.isFinite(pts) || !(length > 0) || Math.abs(pts - cursor) > 0.00001 || length * audioRate > 1024.1) {
        throw new Error('AAC 时间戳或采样数异常，约在 ' + cursor.toFixed(3) + ' 秒');
      }
      cursor = pts + length;
    }
    if (!packets.length || Math.abs(cursor - expected.duration * frame) > frame) throw new Error('音轨时长异常');
  }
}

// Resolve can report 100% for an unreadable MP4, or stretch a single AAC packet
// over a gap. Stream durations alone miss both dropped frames and missing sound.
export async function checkDelivery(path: string, expected: Expected, signal?: AbortSignal, decode = true) {
  const probe = (args: string[]) => run(ffprobeBin(), ['-v', 'error', ...args, path], signal);
  const { streams }: { streams: Stream[] } = JSON.parse(await probe(['-show_streams', '-of', 'json']));
  const videos = streams.filter(s => s.codec_type === 'video');
  const sounds = streams.filter(s => s.codec_type === 'audio');
  const v = videos[0];
  const [n, d] = (v?.avg_frame_rate ?? '').split('/').map(Number);
  const rate = ografFrameRate(expected.fps);
  if (videos.length !== 1 || v.width !== expected.width || v.height !== expected.height
    || !Number.isFinite(n / d) || Math.abs(n / d - rate.numerator / rate.denominator) > 0.0001) {
    throw new Error('底片画幅或帧率不匹配');
  }
  if (sounds.length > 1 || (sounds.length && sounds[0].codec_name !== 'aac')
    || (!sounds.length && expected.media.some(m => m.kind === 'audio' && m.enabled))) {
    throw new Error('需要与工程一致的单条 AAC 音轨');
  }
  const packets = (stream: string) => probe(['-select_streams', stream, '-show_entries', 'packet=pts_time,duration_time', '-of', 'csv=p=0']);
  checkTiming(await packets('v:0'), expected);
  if (sounds.length) checkTiming(await packets('a:0'), expected, Number(sounds[0].sample_rate));
  if (decode) await run(ffmpegBin(), ['-v', 'error', '-nostdin', '-xerror', '-threads', '4', '-i', path,
    '-map', '0:v:0', '-map', '0:a:0?', '-f', 'null', '-'], signal);
  const audioHash = sounds.length ? await run(ffmpegBin(), [
    '-v', 'error', '-nostdin', '-xerror', '-i', path, '-map', '0:a:0', '-c:a', 'copy', '-f', 'hash', '-',
  ], signal) : undefined;
  if (sounds.length && !/^SHA256=[0-9a-f]{64}$/i.test(audioHash ?? '')) throw new Error('无法校验音频载荷');
  return { video: v, audio: sounds.length === 1, audioHash };
}
