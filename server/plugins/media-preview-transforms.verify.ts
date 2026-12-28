import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpegBin } from '../media-binaries.ts';
import { runPreviewProcess } from '../preview-proxy.ts';
import { buildFrame, computePeaks } from './media-preview-transforms.ts';

const sampleRate = 8_000;
const headerSize = 44;

async function writePulseWave(file: string, sampleCount: number, pulses: number[]): Promise<void> {
  const pcmBytes = sampleCount * 2;
  const wave = Buffer.alloc(headerSize + pcmBytes);
  wave.write('RIFF', 0);
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20); // PCM
  wave.writeUInt16LE(1, 22); // mono
  wave.writeUInt32LE(sampleRate, 24);
  wave.writeUInt32LE(sampleRate * 2, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write('data', 36);
  wave.writeUInt32LE(pcmBytes, 40);
  for (const sample of pulses) wave.writeInt16LE(24_576, headerSize + sample * 2);
  await writeFile(file, wave);
}

const temp = await mkdtemp(join(tmpdir(), 'openchatcut-waveform-verify-'));
try {
  const file = join(temp, 'pulses.wav');
  const signal = new AbortController().signal;
  // Compare actual JPEGs, so a successful process that writes no frame also fails.
  async function picture(file: string, seconds: number) {
    const out = join(temp, 'frame.jpg');
    await writeFile(out, '');
    await buildFrame(file, seconds, out, signal);
    const bytes = await readFile(out);
    assert.ok(bytes.length, `missing JPEG at ${seconds}s`);
    return createHash('sha256').update(bytes).digest('hex');
  }
  const single = join(temp, 'single.mp4');
  await runPreviewProcess(ffmpegBin(), [
    '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=24',
    '-frames:v', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', single,
  ], signal, 30_000);
  assert.equal(await picture(single, 1 / 30), await picture(single, 0), 'hold the only frame through EOF');
  for (const variable of [false, true]) {
    const video = join(temp, variable ? 'variable.mp4' : 'two.mp4');
    await runPreviewProcess(ffmpegBin(), [
      '-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=24',
      ...(variable ? ['-vf', "setpts='if(lt(N,2),N,N+29)'", '-fps_mode', 'vfr'] : []),
      '-frames:v', variable ? '5' : '2', '-c:v', 'libx264', '-g', '3', '-pix_fmt', 'yuv420p', video,
    ], signal, 30_000);
    const first = await picture(video, 0);
    const second = await picture(video, 1 / 24);
    assert.notEqual(first, second);
    assert.equal(await picture(video, 1 / 30), first, '30fps preview must hold the first 24fps frame');
    assert.equal(await picture(video, 2 / 30), second, 'last visible frame must survive beyond its PTS');
    if (variable) {
      const third = await picture(video, 31 / 24);
      assert.notEqual(second, third);
      assert.equal(await picture(video, 31 / 24 - 0.0001), second, 'hold the prior frame across a VFR gap');
      assert.equal(await picture(video, 1.30), third, 'seek after the first second');
      const last = await picture(video, 33 / 24);
      assert.notEqual(last, third);
      assert.equal(await picture(video, 1.41), last, 'hold the final frame of a variable-rate GOP');
    }
  }
  // 121 seconds exceeds the old point cap. 1,201 seconds triggers downsampling with the new cap.
  for (const [duration, samplesPerBin] of [[121, 80], [1_201, 81]] as const) {
    const sampleCount = duration * sampleRate;
    const pulseSamples = [12_345, Math.floor(sampleCount / 2) + 789, sampleCount - 13];
    await writePulseWave(file, sampleCount, pulseSamples);
    const { peaks, peaksPerSecond } = await computePeaks(file, duration * 1000, signal);
    assert.equal(peaksPerSecond, sampleRate / samplesPerBin);
    assert.equal(peaks.length, Math.ceil(sampleCount / samplesPerBin));
    assert.deepEqual(
      peaks.flatMap((peak, index) => peak > 0.7 ? [index] : []),
      pulseSamples.map((sample) => Math.floor(sample / samplesPerBin)),
    );
  }
} finally {
  await rm(temp, { recursive: true, force: true });
}

console.log('media-preview-transforms.verify: CFR/VFR stills hold the active frame and waveform peaks follow decoded PCM');
