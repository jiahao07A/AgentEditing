// Exercise the installed timeline's capture handler, proxy cache and subscription.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const code = fs.readFileSync(path.join(__dirname,
  '../.local/OpenChatCut/resources/dist/assets/Editor-BtOEBOtc.js'), 'utf8');
function part(start, end) {
  const i = code.indexOf(start), j = code.indexOf(end,i);
  assert.ok(i >= 0 && j > i, start);
  return code.slice(i,j);
}
const handler = part('onErrorCapture:e=>{if(!(e.target instanceof HTMLVideoElement))return;let t=e.target.currentSrc',
  ',children:[(0,X.jsx)(Ar,').slice('onErrorCapture:'.length);
class Video {}
const origin = 'http://127.0.0.1:5199/';
const api = Function('window','HTMLVideoElement','GN','Ja',
  part('var tP=new Map;function nP(', 'function fP()') +
  part('function mP(e,t){return Ja()', 'function hP(') +
  'return {nP,dP,mP,cP,make:k=>('+handler+')}')(
    {location:{href:origin}},Video,s=>s.startsWith('/media/uploads/'),()=>false);
const sources = ['/media/uploads/one.mp4','/media/uploads/two.mp4'];
const proxies = sources.map(src=>{
  const proxy = {status:'ready', previewSrc:'/api/preview-proxy-file?src='+encodeURIComponent(src)};
  api.nP(src).response={proxy};
  return {src,proxy};
});
let updates=0, stopped=0;
const off=api.dP(sources,()=>updates++);
const capture=api.make({proxies,requestFallback:src=>api.cP(src)});
const play=i=>api.mP(sources[i],api.nP(sources[i]).response.proxy);
function fail(url,video=true) {
  capture({target:Object.assign(video?new Video():{}, {currentSrc:new URL(url,origin).href}),
    stopPropagation(){stopped++}});
}
fail(play(0),false);
fail('https://other.invalid'+play(0));
fail(play(0)+'&extra=1#t=2');
assert.equal(updates,0);
fail(play(0)+'#t=0,3.03');
assert.equal(play(0),sources[0]);
assert.equal(play(1),proxies[1].proxy.previewSrc);
assert.equal(updates,1);
assert.equal(stopped,1);
fail(play(1));
assert.equal(play(1),sources[1]);
assert.equal(updates,2);
fail(sources[0]+'#t=0,3.03');
assert.equal(updates,2);
assert.equal(stopped,2);
off();
console.log('Preview fallback passed');

// Optional integration test. Only synthetic media and local release assets are served.
async function testQueue(){
  let busy=0, peak=0, count=0;
  const queue=Function('fetch',part('const previewLanes=', 'var tP=new Map;function nP(')+';return queuePreviewProxy')(async url=>{
    count++;
    peak=Math.max(peak,++busy);
    await new Promise(resolve=>setImmediate(resolve));
    busy--;
    if(url===1)throw Error('offline');
  });
  const jobs=Array.from({length:152},(_,i)=>{
    const controller=new AbortController();
    const job=queue(i,{signal:controller.signal});
    if(i===8)controller.abort();
    return job;
  });
  const results=await Promise.allSettled(jobs);
  assert.equal(peak,2);
  assert.equal(count,151);
  assert.equal(results.filter(x=>x.status==='rejected').length,2);
}
async function testVoice(){
  let cleanup, saved, requested, released, size=128*1024*1024;
  const react={useMemo:f=>f(),useState:()=>[null,value=>{saved=value}],useEffect:f=>{cleanup=f()}};
  const urls={createObjectURL:()=> 'blob:test',revokeObjectURL:url=>{released=url}};
  const useVoice=Function('GN','Y','URL','fetch',
    part('function usePreviewVoice(', 'const previewLanes=')+';return usePreviewVoice')(
    src=>src?.startsWith('/media/uploads/'),react,urls,async (src,options)=>{
      requested={src,signal:options.signal};
      return {status:200,headers:{get:key=>key==='content-length'?String(size):'audio/wav'},
        blob:async()=>({size})};
    });
  const item={kind:'audio',src:'/media/uploads/test.WAV',durationInFrames:500};
  const project={timelines:[{id:'test',items:[item,
    {...item,src:'https://other.invalid/test.wav',durationInFrames:600},
    {...item,src:'/media/uploads/small.wav',durationInFrames:100}]}]};
  useVoice(project,'test');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(requested.src,item.src);
  assert.equal(saved.url,'blob:test');
  cleanup();
  assert.equal(released,'blob:test');
  size++;
  useVoice(project,'test');
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(requested.signal.aborted);
  assert.equal(saved,null);
  size=1024;
  useVoice(project,'test');
  cleanup();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(saved,null);
}
Promise.all([testQueue(),testVoice()]).then(()=>process.argv.includes('--browser')&&testPlayer()).catch(error=>{
  console.error(error);
  process.exitCode=1;
});
async function testPlayer(){
  const {chromium}=require(require.resolve('playwright',{paths:[__dirname,
    path.join(process.env.APPDATA||'.','npm/node_modules/@playwright/cli')]}));
  const ffmpeg=path.join(__dirname,'../.local/OpenChatCut/resources/app.asar.unpacked/node_modules/ffmpeg-static/ffmpeg.exe');
  const sample=(filter,...args)=>require('node:child_process').execFileSync(ffmpeg,
    ['-v','error','-f','lavfi','-i',filter,...args,'pipe:1'],{maxBuffer:3000000});
  const video=sample('color=c=red:s=320x180:r=30:d=6','-c:v','libx264','-movflags','frag_keyframe+empty_moov+default_base_moof','-g','15','-f','mp4');
  const audio=sample('sine=frequency=440:duration=6','-f','wav');
  const browser=await chromium.launch({channel:'chrome',args:['--autoplay-policy=no-user-gesture-required']});
  try{
    const page=await browser.newPage();
    const errors=[];
    let missing=0;
    let emptyRequests=0;
    page.on('pageerror',e=>errors.push(e.message));
    let releaseAudio;
    const audioReady=new Promise(resolve=>{releaseAudio=resolve});
    await page.route('**/*',async route=>{
      const url=new URL(route.request().url());
      if(url.origin!=='http://localhost')return route.abort();
      if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:'<div style="width:320px;height:180px" id="root"></div>'});
      if(/^\/assets\/[\w.-]+\.js$/.test(url.pathname))
        return route.fulfill({path:path.join(__dirname,'../.local/OpenChatCut/resources/dist',url.pathname)});
      if(url.pathname==='/api/preview-proxy-file'){
        missing++;
        return route.fulfill({status:404,json:{error:'preview proxy is not ready'}});
      }
      if(url.pathname===sources[0]){
        const range=/bytes=(\d+)-(\d*)/.exec(route.request().headers().range);
        if(!range)return route.fulfill({body:video,contentType:'video/mp4'});
        const start=Number(range[1]), end=Math.min(Number(range[2]||video.length-1),video.length-1);
        return route.fulfill({status:206,headers:{'Content-Range':'bytes '+start+'-'+end+'/'+video.length,'Accept-Ranges':'bytes'},
          body:video.subarray(start,end+1),contentType:'video/mp4'});
      }
      if(url.pathname==='/deleted.wav'){
        emptyRequests++;
        return route.fulfill({body:audio,contentType:'audio/wav'});
      }
      if(url.pathname==='/voice.wav'){
        await audioReady;
        return route.fulfill({body:audio,contentType:'audio/wav'});
      }
      return route.abort();
    });
    await page.goto('http://localhost/');
    await page.evaluate(async ({handler,src,previewSrc,cache})=>{
      const react=await import('/assets/react-DUVq_3mI.js');
      const {createElement:h,useState}=react.i();
      const {r:Player}=await import('/assets/remotion-DoWgrJAH.js');
      const {t:Composition}=await import('/assets/TimelineComposition-DF4RAuip.js');
      const {t:history}=await import('/assets/reduce-Cy8sRYib.js');
      const single={id:'blank',track:'blank',kind:'audio',src:'/deleted.wav',startFrame:90,
        durationInFrames:30,transcript:[{text:'test',start:0,end:1000}]};
      const timeline={id:'t',fps:30,tracks:{blank:{kind:'audio'}},trackOrder:['blank'],items:[single]};
      const initial={past:[],future:[],present:{timelines:[timeline],activeTimelineId:'t',assets:[]}};
      const [blank]=history(initial,{type:'deleteWords',id:'blank',idxs:[0]}).present.timelines[0].items;
      if(blank.durationInFrames!==1||blank.deletedWordIdx?.[0]!==0)throw Error('删除唯一词失败');
      const api=Function('GN','Ja',cache+';return {nP,dP,mP,cP}')(s=>s.startsWith('/media/uploads/'),()=>false);
      const entry=api.nP(src);
      entry.response={proxy:{status:'ready',previewSrc}};
      function Test(){
        const [,set]=useState(0);
        react.i().useLayoutEffect(()=>api.dP([src],()=>set(x=>x+1)),[]);
        const proxy=entry.response.proxy;
        const url=api.mP(src,proxy);
        const k={proxies:[{src,proxy}],requestFallback:api.cP};
        const state={id:'test',width:320,height:180,fps:30,fit:'contain',assets:[],tracks:{
          v:{kind:'video'},a:{kind:'audio'},blank:{kind:'audio'}},items:[blank,
          {id:'1',track:'v',kind:'video',src:url,startFrame:0,durationInFrames:90,volume:0},
          {id:'2',track:'v',kind:'video',src,startFrame:90,durationInFrames:90,volume:0},
          {id:'3',track:'a',kind:'audio',src:'/voice.wav',startFrame:0,durationInFrames:180,volume:1,
            transcript:[{start:0,end:2400},{start:1400,end:6000}],deletedWordIdx:[]}]};
        return h('div',{onErrorCapture:Function('k','return ('+handler+')')(k)},
          h(Player,{style:{width:320,height:180},component:Composition,inputProps:{state},compositionWidth:320,compositionHeight:180,
            durationInFrames:180,fps:30,autoPlay:true,acknowledgeRemotionLicense:true,
            ref:p=>{window.player=p}}));
      }
      react.n().createRoot(document.getElementById('root')).render(h(Test));
    },{handler,src:sources[0],previewSrc:proxies[0].proxy.previewSrc,
       cache:part('var tP=new Map;function nP(', 'function fP()')+part('function mP(e,t){return Ja()', 'function hP(')});
    await page.waitForFunction(()=>window.player?.isPlaying());
    await new Promise(resolve=>setTimeout(resolve,900));
    const silentFrames=await page.evaluate(()=>window.player.getCurrentFrame());
    releaseAudio();
    assert.ok(silentFrames<=2,'Playback advanced without audio: '+silentFrames);
    await page.waitForFunction(()=>[...document.querySelectorAll('audio')].some(a=>a.currentSrc.endsWith('/voice.wav')&&a.readyState>=3&&a.currentTime>0),null,{timeout:6000});
    await page.evaluate(async ()=>{
      const voice=[...document.querySelectorAll('audio')].find(a=>a.currentSrc.endsWith('/voice.wav'));
      const context=new AudioContext();
      await context.resume();
      const analyser=context.createAnalyser();
      context.createMediaStreamSource(voice.captureStream()).connect(analyser);
      window.tone=()=>{
        const bins=new Uint8Array(analyser.frequencyBinCount);
        analyser.getByteFrequencyData(bins);
        return bins.indexOf(Math.max(...bins))*context.sampleRate/analyser.fftSize;
      };
    });
    for(const frame of [50,110]){
      await page.waitForFunction(f=>window.player?.getCurrentFrame()>=f,frame,{timeout:12000})
        .catch(e=>{throw Error(errors.join(',')||e.message)});
      const png=await page.locator('#root').screenshot();
      const result=await page.evaluate(async data=>{
        const bitmap=await createImageBitmap(await (await fetch('data:image/png;base64,'+data)).blob());
        const ctx=new OffscreenCanvas(1,1).getContext('2d');
        ctx.drawImage(bitmap,160,90,1,1,0,0,1,1);
        const voice=[...document.querySelectorAll('audio')].find(a=>a.currentSrc.endsWith('/voice.wav'));
        return {pixel:Array.from(ctx.getImageData(0,0,1,1).data),frame:window.player.getCurrentFrame(),
          seconds:voice?.currentTime,tone:window.tone(),audible:voice&&!voice.paused&&!voice.muted&&voice.volume>0};
      },png.toString('base64'));
      console.log(result);
      assert.ok(result.frame<frame+30);
      assert.ok(result.pixel[0]>200&&result.pixel[1]<30&&result.pixel[2]<30);
      assert.ok(result.audible&&Math.abs(result.seconds-result.frame/30)<0.5);
      assert.ok(Math.abs(result.tone-440)<30);
    }
    assert.ok(missing>0);
    assert.equal(emptyRequests,0,'静音占位不应加载原声');
    assert.deepEqual(errors,[]);
    console.log('Player crossed cut after HTTP 404');
  }finally{await browser.close()}
}
