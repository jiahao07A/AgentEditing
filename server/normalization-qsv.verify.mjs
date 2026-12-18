// Optional hardware verification on a Windows PC equipped with Intel QSV.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { encodeTranscodedVideo } from './media-normalization.ts';
import { ffmpegBin, ffprobeBin } from './media-binaries.ts';
import { h264KeyframeArgs } from './media-acceleration.ts';

// Even on a CI machine without an Intel GPU, verify the GOP cap and IDR request.
for (const rate of [23.976, 30, 59.94]) {
  const qsv = h264KeyframeArgs('h264_qsv', rate);
  assert.equal(qsv[qsv.indexOf('-g') + 1], String(Math.round(rate)));
  assert.equal(qsv[qsv.indexOf('-forced_idr') + 1], '1');
  assert.equal(h264KeyframeArgs('libx264', rate).includes('-forced_idr'), false);
}

if (process.env.AGENTEDITING_VERIFY_QSV !== '1') {
  console.log('QSV hardware check requires an Intel GPU. Set AGENTEDITING_VERIFY_QSV=1 to run.');
  process.exit(0);
}
const ffmpeg = ffmpegBin();
fs.mkdirSync('.tmp', { recursive: true });
const dir = fs.mkdtempSync(path.resolve('.tmp/normalize-'));
const input = path.join(dir, 'input.mp4');
execFileSync(
  ffmpeg,
  [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=640x360:rate=30:duration=2',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=2',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    input,
  ],
  { windowsHide: true },
);
async function sourceDigest() {
  const digest = createHash('sha256');
  for await (const chunk of fs.createReadStream(input)) digest.update(chunk);
  return digest.digest('hex');
}
function audioDigest(file) {
  return execFileSync(
    ffmpeg,
    ['-v', 'error', '-i', file, '-map', '0:a:0', '-c:a', 'copy', '-f', 'hash', '-hash', 'sha256', '-'],
    { encoding: 'utf8', windowsHide: true },
  ).trim();
}
async function test(forceFailure, expectedAudio) {
  const out = path.join(dir, forceFailure ? 'fallback.mp4' : 'qsv.mp4');
  const attempts = [];

  await encodeTranscodedVideo(
    ffmpeg,
    { inputPath: input, hasAudio: true },
    ['-c:a', 'copy'],
    ['-movflags', '+faststart', out],
    { targetW: 1920, targetH: 1080, targetBitrate: 8000000, targetFps: 30, convertToCfr: true, forceKeyframes: true },
    out,
    {
      preferred: 'h264_qsv',
      runFfmpeg: async (args) => {
        assert.equal(args.includes('-hwaccel'), false);
        assert.equal(args[args.indexOf('-reinit_filter') + 1], '0');
        assert.equal(args[args.indexOf('-g') + 1], '30');
        assert.equal(args[args.indexOf('-force_key_frames') + 1], 'expr:gte(t,n_forced*1)');
        const encoder = args[args.indexOf('-c:v') + 1];
        attempts.push(encoder);
        if (forceFailure && encoder === 'h264_qsv') throw Error('模拟硬件编码器不可用');

        execFileSync(ffmpeg, args, { timeout: 120000, windowsHide: true });
      },
    },
  );
  assert.deepEqual(attempts, forceFailure ? ['h264_qsv', 'libx264'] : ['h264_qsv']);
  const streams = JSON.parse(
    execFileSync(ffprobeBin(), ['-v', 'error', '-show_streams', '-of', 'json', out]),
  ).streams;
  const [video, audio] = streams;
  assert.deepEqual(
    [video.codec_name, video.width, video.height, video.avg_frame_rate, audio.codec_name],
    ['h264', 1920, 1080, '30/1', 'aac'],
  );
  assert.equal(Number(video.nb_frames), 60, 'all two seconds of video must be present');
  assert.ok(Math.abs(Number(video.start_time)) <= 1 / 30, `unexpected video lead-in: ${video.start_time}`);
  assert.ok(Math.abs(Number(audio.start_time)) <= 1 / 30, `unexpected audio lead-in: ${audio.start_time}`);
  assert.ok(Math.abs(Number(video.duration) - Number(audio.duration)) < 1 / 30);
  execFileSync(ffmpeg, ['-v', 'error', '-xerror', '-i', out, '-f', 'null', '-'], { windowsHide: true });
  assert.equal(audioDigest(out), expectedAudio, '音频压缩载荷发生变化');
  console.log(attempts.join(' -> '), video.nb_frames, video.duration, audio.duration);
}
async function main() {
  const before = await sourceDigest(),
    audio = audioDigest(input);
  assert.match(audio, /^SHA256=[a-f0-9]{64}$/i);
  try {
    await test(false, audio);
    await test(true, audio);
  } finally {
    assert.equal(await sourceDigest(), before, '原片内容发生变化');
  }
  console.log('通过：原片及两条编码路径的 AAC 载荷校验。');
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
