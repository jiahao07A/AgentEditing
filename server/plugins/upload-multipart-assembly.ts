import { createReadStream, createWriteStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import {
  createContentHashAccumulator,
  type ContentHashResult,
} from '../../shared/node-content-hash.ts';

/** Concatenate ordered part files while hashing the exact published byte stream. */
export async function assembleHashedParts(
  partPaths: readonly string[],
  destination: string,
): Promise<ContentHashResult> {
  await unlink(destination).catch(() => {});
  const output = createWriteStream(destination);
  const accumulator = createContentHashAccumulator();
  async function* chunks() {
    for (const path of partPaths) yield* createReadStream(path);
  }
  try {
    // One pipeline owns the output and its listeners for the entire upload.
    await pipeline(chunks(), accumulator.createTransform(), output);
  } catch (error) {
    output.destroy();
    await unlink(destination).catch(() => {});
    throw error;
  }
  return accumulator.digest();
}
