import type { BigIntStats } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { atomicWriteFile } from './plugins/project-store-durable.ts';
import { normalizeReason, probeVideo, type ProbeMeta, type NormalizeStreamPlan } from './media-normalization.ts';
import { normalizeSha256Hash } from '../shared/content-hash.ts';

export interface NormalizeCachePlan {
  readonly meta: ProbeMeta;
  readonly targetW: number;
  readonly targetH: number;
  readonly targetBitrate: number;
  readonly targetFps: number;
  readonly convertToCfr: boolean;
  readonly optimizeOutput: boolean;
  readonly streamPlan: NormalizeStreamPlan;
}

const recordPath = (output: string) => join(dirname(output), `.${basename(output)}.normalization.json`);

function fingerprint(info: BigIntStats) {
  return {
    size: String(info.size), dev: String(info.dev), ino: String(info.ino),
    mtimeNs: String(info.mtimeNs), ctimeNs: String(info.ctimeNs),
  };
}

export async function normalizeCacheKey(input: string, plan: NormalizeCachePlan): Promise<string> {
  const [path, info] = await Promise.all([realpath(input), stat(input, { bigint: true })]);
  // A filesystem fingerprint detects ordinary replacement/editing, not every
  // content change: metadata can be preserved or have coarse resolution. This
  // is not a full content hash, and does not claim byte-for-byte source identity.
  // FAT32/exFAT in particular can miss same-size edits within a timestamp tick.
  return JSON.stringify({
    // v3 forced the first DTS to zero, delaying playback of B-frame video.
    // Change the encoding plan identity only, not the sidecar file format.
    version: 4, path, ...fingerprint(info),
    width: plan.targetW, height: plan.targetH, bitrate: plan.targetBitrate,
    fps: plan.targetFps, cfr: plan.convertToCfr, optimize: plan.optimizeOutput,
    streams: plan.streamPlan,
  });
}

export async function assertNormalizeSourceUnchanged(input: string, key: string, plan: NormalizeCachePlan): Promise<void> {
  if (await normalizeCacheKey(input, plan) !== key) {
    throw new Error('source changed during normalization; retry the media import');
  }
}

export async function writeNormalizeCacheRecord(output: string, key: string): Promise<void> {
  const info = await stat(output, { bigint: true });
  await atomicWriteFile(recordPath(output), JSON.stringify({ version: 3, key, ...fingerprint(info) }));
}

/** Byte identity survives only while this upload matches the published derivative. */
export async function readNormalizedUploadSourceHashes(output: string, outputHash: string, signal?: AbortSignal): Promise<string[]> {
  signal?.throwIfAborted();
  try {
    const record = JSON.parse(await readFile(recordPath(output), { encoding: 'utf8', signal })) as {
      version?: unknown; outputHash?: unknown; sourceHashes?: unknown;
    } | null;
    if (record?.version !== 'normalized-upload-v1' || record.outputHash !== outputHash || !Array.isArray(record.sourceHashes)) {
      return [];
    }
    const hashes = record.sourceHashes.map(normalizeSha256Hash);
    return hashes.every(hash => hash !== undefined) ? hashes : [];
  } catch {
    signal?.throwIfAborted();
    return [];
  }
}

export async function writeNormalizedUploadRecord(output: string, outputHash: string, sourceHashes: string[]): Promise<void> {
  await atomicWriteFile(recordPath(output), JSON.stringify({ version: 'normalized-upload-v1', outputHash, sourceHashes }));
}

/** Reuse only complete, compatible output for the same source and processing plan. */
export async function reusableNormalizeCache(
  input: string,
  output: string,
  key: string,
  plan: NormalizeCachePlan,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const cached = await stat(output, { bigint: true });
    if (!cached.isFile() || cached.size === 0n) return false;
    // Missing, old, or unreadable records are misses. Codec/duration matches
    // establish playback compatibility, not which source produced the cache.
    const record = JSON.parse(await readFile(recordPath(output), 'utf8')) as {
      version?: number; key?: string; size?: string; dev?: string; ino?: string; mtimeNs?: string; ctimeNs?: string;
    };
    const identity = fingerprint(cached);
    if (record.version !== 3 || record.key !== key
      || (['size', 'dev', 'ino', 'mtimeNs', 'ctimeNs'] as const).some((field) => record[field] !== identity[field])) return false;
    const meta = await probeVideo(output, signal);
    if (normalizeReason(meta, plan.targetBitrate, false, false)) return false;
    if (meta.width !== plan.targetW || meta.height !== plan.targetH || meta.hasAudio !== plan.meta.hasAudio) return false;
    if (meta.videoCodec !== (plan.streamPlan.transcodeVideo ? 'h264' : plan.meta.videoCodec)) return false;
    if (meta.hasAudio && meta.audioCodec !== (plan.streamPlan.transcodeAudio ? 'aac' : plan.meta.audioCodec)) return false;
    const durationTolerance = Math.max(0.25, 2 / plan.targetFps);
    if (Math.abs(meta.duration - plan.meta.duration) > durationTolerance) return false;
    if (meta.avgFrameRate && Math.abs(meta.avgFrameRate - plan.targetFps) > 0.01) return false;
    // The source may have changed while probing the cached output.
    return await normalizeCacheKey(input, plan) === key;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}
