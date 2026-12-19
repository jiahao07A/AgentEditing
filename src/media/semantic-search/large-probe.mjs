// Offline CPU smoke test. Pass the directory containing the pinned model files.
import { AutoProcessor, AutoTokenizer, ChineseCLIPModel, RawImage, env } from '@huggingface/transformers';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { SEMANTIC_LARGE_CANDIDATE as candidate } from '../../../shared/vector-inference-contract.ts';

import { modelPackDefinition } from '../../../shared/model-packs/catalog.ts';

const dir = resolve(process.argv[2]);
for (const { path: file, sha256: hash } of modelPackDefinition('visual-semantics-large').files) {
  assert.equal(createHash('sha256').update(readFileSync(resolve(dir, file))).digest('hex'), hash, file);
}
env.allowRemoteModels = false;
const start = performance.now();
const tokenizer = await AutoTokenizer.from_pretrained(dir);
const processor = await AutoProcessor.from_pretrained(dir);
const model = await ChineseCLIPModel.from_pretrained(dir, { dtype: candidate.dtype, device: process.argv[3] ?? 'cpu' });
try {
  console.log('loadMs', performance.now() - start);
  const edge = candidate.inputEdge;
  const rgba = new Uint8ClampedArray(edge * edge * 4);
  for (let i = 0; i < rgba.length; i += 4) rgba[i] = rgba[i + 3] = 255;
  for (const text of ['', '红色背景', '蓝色背景']) {
    const before = performance.now();
    const image = await processor(new RawImage(rgba, edge, edge, 4));
    assert.deepEqual(image.pixel_values.dims, [1, 3, edge, edge]);
    const output = await model({ ...image, ...tokenizer([text], { padding: true, truncation: true }) });
    for (const key of ['image_embeds', 'text_embeds']) {
      const vector = output[key].data;
      assert.equal(vector.length, candidate.embeddingDimension);
      assert(Math.abs(Math.hypot(...vector) - 1) < 0.001);
    }
    console.log({ text, ms: performance.now() - before, peakKiB: process.resourceUsage().maxRSS });
  }
} finally {
  await model.dispose();
}
