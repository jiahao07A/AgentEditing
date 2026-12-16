// 在隔离目录运行发布包中的转码函数，不调用会发布云端副本的 HTTP 路由。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const asar = require(require.resolve('@electron/asar', {
  paths: [__dirname, path.join(process.env.APPDATA, 'npm')]
}));
const resources = path.resolve(__dirname, '../.local/OpenChatCut/resources');
const archive = path.join(resources, 'app.asar');
const ffmpeg = path.join(resources, 'app.asar.unpacked/node_modules/ffmpeg-static/ffmpeg.exe');
const file = 'desktop-dist/app-main.mjs';
const bytes = asar.extractFile(archive, file);
const integrity = asar.getRawHeader(archive).header.files['desktop-dist'].files['app-main.mjs'].integrity;
const hash = b => createHash('sha256').update(b).digest('hex');
assert.ok(['a605904625e968b5e599a9ef203804e59f03f3ffdc41eabc2512df391ad8bedb',
  'b681eae7c4616496182107a5e5583eb19f132950a5e9f605c90f2979cc6b0ee2'].includes(hash(bytes)));
assert.equal(integrity.hash, hash(bytes));
integrity.blocks.forEach((h,i) => assert.equal(h,
  hash(bytes.subarray(i*integrity.blockSize,(i+1)*integrity.blockSize))));
const source = bytes.toString();
const names = ['encodeNormalized','encodeTranscodedVideo','normalizeInputArgs','h264EncodingArgs','h264EncoderAttempts',
  'isHardwareH264Encoder','h264EncoderFallbackReason','throwIfNormalizationAborted',
  'ffmpegThreadArgs','ffmpegThreadCount'];
const functions = names.map(name => {
  const start = source.indexOf('function '+name+'(');
  assert.ok(start>0);
  return source.slice(source.lastIndexOf('\n',start)+1,source.indexOf('\n}\n',start)+2);
}).join('\n');
const input = path.resolve(process.argv[2]);
async function sourceDigest() {
  const digest=createHash('sha256');
  for await (const chunk of fs.createReadStream(input)) digest.update(chunk);
  return digest.digest('hex');
}
function audioDigest(file) {
  return execFileSync(ffmpeg,['-v','error','-i',file,'-map','0:a:0','-c:a','copy',
    '-f','hash','-hash','sha256','-'],{encoding:'utf8',windowsHide:true}).trim();
}
const dir = fs.mkdtempSync(path.resolve(__dirname,'../.local/normalize-test-'));
async function test(forceFailure,expectedAudio) {
  const out = path.join(dir,forceFailure?'fallback.mp4':'qsv.mp4');
  const attempts = [];
  const context = {
    FORCED_KEYFRAME_INTERVAL_SECONDS:1,
    ffmpegBin:()=>ffmpeg, resolveH264Encoder:async()=>'h264_qsv',
    probeEncoderQualityMode:async()=>'cqp', HARDWARE_ENCODERS:{h264_qsv:true},
    FFMPEG_TIMEOUT_MS6:120000, availableParallelism:require('node:os').availableParallelism,
    unlink26:async name=>{assert.equal(name,out);await fs.promises.unlink(out)},
    run4:async (cmd,args,timeout)=>{
      assert.equal(args.includes('-hwaccel'),false);
      assert.equal(args[args.indexOf('-reinit_filter')+1],'0');
      assert.equal(args[args.indexOf('-force_key_frames')+1],'expr:gte(t,n_forced*1)');
      const encoder=args[args.indexOf('-c:v')+1];
      attempts.push(encoder);
      if(forceFailure && encoder==='h264_qsv') throw Error('模拟硬件编码器不可用');
      execFileSync(cmd,args,{timeout,windowsHide:true});
    }
  };
  const encode = Function(...Object.keys(context),functions+'\nreturn encodeNormalized;')(...Object.values(context));
  await encode(input,out,{hasAudio:true,longGop:true},1920,1080,8000000,30,true,{transcodeVideo:true,transcodeAudio:false});
  assert.deepEqual(attempts,forceFailure?['h264_qsv','libx264']:['h264_qsv']);
  const streams=JSON.parse(execFileSync('ffprobe',['-v','error','-show_streams','-of','json',out])).streams;
  const [video,audio]=streams;
  assert.deepEqual([video.codec_name,video.width,video.height,video.avg_frame_rate,audio.codec_name],
    ['h264',1920,1080,'30/1','aac']);
  assert.ok(Math.abs(Number(video.duration)-Number(audio.duration))<1/30);
  execFileSync(ffmpeg,['-v','error','-xerror','-i',out,'-f','null','NUL'],{windowsHide:true});
  assert.equal(audioDigest(out),expectedAudio,'音频压缩载荷发生变化');
  console.log(attempts.join(' -> '),video.nb_frames,video.duration,audio.duration);
}
async function main() {
  const before=await sourceDigest(), audio=audioDigest(input);
  assert.match(audio,/^SHA256=[a-f0-9]{64}$/i);
  try {
    await test(false,audio);
    await test(true,audio);
  } finally {
    assert.equal(await sourceDigest(),before,'原片内容发生变化');
  }
  console.log('通过：原片及两条编码路径的 AAC 载荷校验。');
}
main().catch(error=>{console.error(error);process.exitCode=1});
