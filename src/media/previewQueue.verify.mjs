import assert from 'node:assert/strict';
import { failedPreviewSource, requestPreviewProxy } from './previewMedia.ts';

const src = '/media/uploads/voice.mp4';
const previewSrc = '/api/preview-proxy-file?src=' + encodeURIComponent(src);
const proxies = [{ src, proxy: { status: 'ready', previewSrc } }];
const origin = 'http://localhost/';
assert.deepEqual(failedPreviewSource(proxies, previewSrc + '#t=0,3.03', origin), { src, proxyFailed: true });
assert.deepEqual(failedPreviewSource(proxies, src + '#t=2', origin), { src, proxyFailed: false });
assert.equal(failedPreviewSource(proxies, previewSrc + '&other=1', origin), undefined);
assert.equal(failedPreviewSource(proxies, 'https://other.invalid' + previewSrc, origin), undefined);
assert.equal(failedPreviewSource(proxies, '', origin), undefined);

const original = globalThis.fetch;
let count = 0,
  active = 0,
  peak = 0;
try {
  globalThis.fetch = async () => {
    const id = ++count;
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    if (id === 1) throw new Error('temporary failure');
    return Response.json({ proxy: { status: 'ready', previewSrc } });
  };
  const urls = Array.from({ length: 152 }, (_, index) => '/media/uploads/test' + index + '.mp4');
  await Promise.all([...urls, ...urls].map((url) => requestPreviewProxy(url)));
  assert.equal(count, 152);
  assert.equal(peak, 2);
  assert.equal(active, 0);
  console.log('Preview queue: duplicate requests shared, max two active, recovers after failure');
} finally {
  globalThis.fetch = original;
}
