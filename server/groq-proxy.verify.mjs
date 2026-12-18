// Exercise the real model probe and Groq SDK. All HTTP responses are local fixtures.
import assert from 'node:assert/strict';
import { PROBES } from './key-probes.ts';
import { proxyDispatcher } from './outbound-proxy.ts';
import { transcribeCloudAudio } from './plugins/transcription-providers.ts';

const base = 'https://api.groq.com/openai/v1';
const audio = Buffer.alloc(32044);
audio.write('RIFF');
audio.writeUInt32LE(audio.length - 8, 4);
audio.write('WAVEfmt ', 8);
audio.writeUInt32LE(16, 16);
audio.writeUInt16LE(1, 20);
audio.writeUInt16LE(1, 22);
audio.writeUInt32LE(16000, 24);
audio.writeUInt32LE(32000, 28);
audio.writeUInt16LE(2, 32);
audio.writeUInt16LE(16, 34);
audio.write('data', 36);
audio.writeUInt32LE(32000, 40);
const calls = [];

const originalFetch = globalThis.fetch;
const originalProxy = process.env.HTTPS_PROXY;
globalThis.fetch = async (url, init) => {
  const endpoint = String(url);
  assert.equal(init.dispatcher, proxyDispatcher());
  assert.equal(Boolean(init.dispatcher), Boolean(process.env.HTTPS_PROXY));
  calls.push(endpoint);
  return Response.json({
    text: '测试',
    x_groq: { id: 'offline' },
    words: [{ word: '测试', start: 0, end: 1 }],
    duration: 1,
    language: 'zh',
  });
};
try {
  let previous;
  for (const [proxy, configured, expected] of [
    ['http://127.0.0.1:7890', base, base],
    ['http://127.0.0.1:7891', 'https://gateway.invalid/groq/v1///', 'https://gateway.invalid/groq/v1'],
    ['', base + '/', base],
  ]) {
    process.env.HTTPS_PROXY = proxy;
    const current = proxyDispatcher();
    assert.notEqual(current, previous);
    await previous?.close();
    previous = current;
    const response = await PROBES['transcription/groq'].run(
      (name) => ({ GROQ_API_KEY: 'offline', GROQ_BASE_URL: configured })[name] ?? '',
    );
    assert.equal(response.status, 200);
    const result = await transcribeCloudAudio(
      { groqApiKey: 'offline', groqBaseUrl: configured, groqModel: 'whisper-large-v3' },
      { provider: 'groq', audio, language: 'zh', diarize: false },
    );
    assert.equal(result.text, '测试');
    assert.deepEqual(result.words, [{ text: '测试', start: 0, end: 1000, speaker: null }]);
    assert.deepEqual(calls.splice(0), [expected + '/models', expected + '/audio/transcriptions']);
  }
} finally {
  globalThis.fetch = originalFetch;
  if (originalProxy === undefined) delete process.env.HTTPS_PROXY;
  else process.env.HTTPS_PROXY = originalProxy;
}
console.log('Groq: model probe and transcription follow proxy changes and clearing (offline)');
