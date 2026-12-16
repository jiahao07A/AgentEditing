// 通过 OpenChatCut 自带的 Electron 运行。默认离线，不读取用户密钥。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../.local/OpenChatCut/resources/app.asar');
const source = fs.readFileSync(path.join(root, 'desktop-dist/app-main.mjs'), 'utf8');
assert.equal(require('node:crypto').createHash('sha256').update(source).digest('hex'),
  '6a16055fa2bd40fa0e94f1cfaeabbe4e6e0e1181f4f367fceea48298d9885e44');
const sdk = name => require(path.join(root, 'node_modules', name));
function section(start, end) {
  const i = source.indexOf(start);
  const j = source.indexOf(end, i);
  assert.ok(i >= 0 && j > i, start);
  return source.slice(i, j + end.length);
}
const fn = name => section('function ' + name + '(', '\n}');
const code = [
  'let cachedDispatcherUrl="", cachedDispatcher=null;',
  fn('outboundProxyUrl'), fn('proxyDispatcher'), fn('probeUrlError'),
  section('var fetchWithProxy15 =', '\n};'),
  section('var PROBE_TIMEOUT_MS4 =', ';'),
  section('var t = () => AbortSignal.timeout(PROBE_TIMEOUT_MS4)', 'var bearer = (key) => ({ Authorization: `Bearer ${key}` });'),
  section('var groqProbe =', '\n};'), fn('requireProviderKey'), 'async ' + fn('runProvider'),
  'return {groqProbe,runProvider,proxyDispatcher};'
].join('\n');
const build = Function('getKey','environmentProxyUrl','ProxyAgent','createGroq','transcribe','fetch',code);
async function test() {
  const live = process.argv.includes('--live');
  const base = 'https://api.groq.com/openai/v1';
  const config = live ? require('node:util').parseEnv(fs.readFileSync(
    path.join(process.env.APPDATA,'openchatcut/.env.local'),'utf8')) :
    {GROQ_API_KEY:'offline', GROQ_BASE_URL:base, GROQ_TRANSCRIPTION_MODEL:'whisper-large-v3'};
  if (live && (config.GROQ_BASE_URL !== base || config.PROXY_URL !== 'http://127.0.0.1:7890' ||
      config.GROQ_TRANSCRIPTION_MODEL !== 'whisper-large-v3' || !config.GROQ_API_KEY)) throw Error('配置不匹配');
  const get = name => config[name] || '';
  const audio = Buffer.alloc(32044);
  audio.write('RIFF'); audio.writeUInt32LE(audio.length-8,4); audio.write('WAVEfmt ',8);
  audio.writeUInt32LE(16,16); audio.writeUInt16LE(1,20); audio.writeUInt16LE(1,22);
  audio.writeUInt32LE(16000,24); audio.writeUInt32LE(32000,28); audio.writeUInt16LE(2,32);
  audio.writeUInt16LE(16,34); audio.write('data',36); audio.writeUInt32LE(32000,40);
  const calls = [];
  const nativeFetch = global.fetch;
  const request = async (url, init) => {
    const endpoint = String(url);
    assert.ok([base+'/models',base+'/audio/transcriptions'].includes(endpoint));
    assert.equal(init.dispatcher, api.proxyDispatcher());
    assert.equal(Boolean(init.dispatcher), Boolean(config.PROXY_URL));
    calls.push(endpoint);
    if (live) return nativeFetch(url, {...init, redirect:'error'});
    return Response.json({text:'测试',x_groq:{id:'offline'},words:[{word:'测试',start:0,end:1}],duration:1,language:'zh'});
  };
  // 默认拒绝未走自定义 fetch 的请求，防止离线测试访问外网。
  global.fetch = async () => { throw Error('绕过代理封装'); };
  const api = build(get,()=>'',sdk('undici').ProxyAgent,sdk('@ai-sdk/groq').createGroq,
    sdk('ai').transcribe,request);
  let previous;
  for (const proxy of live ? [config.PROXY_URL] : ['http://127.0.0.1:7890','http://127.0.0.1:7891','']) {
    config.PROXY_URL = proxy;
    const current = api.proxyDispatcher();
    assert.notEqual(current,previous);
    await previous?.close();
    previous = current;
    const response = await api.groqProbe.run(get);
    assert.equal(response.status,200);
    await response.text();
    const result = await api.runProvider({groqApiKey:get('GROQ_API_KEY'),groqBaseUrl:base,
      groqModel:get('GROQ_TRANSCRIPTION_MODEL')},{provider:'groq',audio,language:'zh'});
    assert.equal(typeof result.text,'string');
    assert.deepEqual(calls.splice(0),[base+'/models',base+'/audio/transcriptions']);
    console.log(live ? '在线' : '离线',proxy || '无代理','模型列表与 Groq SDK 转写通过');
  }
  await previous?.close();
}
test().catch(error => {
  console.error('验证失败',error.name,error.statusCode || '',error.stack?.split('\n').find(s=>s.includes('at ') && s.includes('Test-GroqProxy'))?.match(/:\d+:\d+/)?.[0]);
  process.exitCode = 1;
});
