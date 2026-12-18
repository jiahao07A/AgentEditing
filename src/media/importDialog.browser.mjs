import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { build } from 'esbuild';
import { createNameAllocator } from './importQueue.ts';
import { normalizeMediaName as normalize } from './mediaImportConflict.ts';
import { verifyImportLifecycle } from './importLifecycle.browser.mjs';

{
 const reserve=createNameAllocator([{name:'cover (2).jpg'}]);
 const rows=Array.from({length:5000},(_,i)=>({file:{name:i%2?'COVER.jpg':'cover.jpg',size:i+1}}));
 rows.forEach(reserve);

 assert.equal(rows[0].reservedName,'cover.jpg');
 assert.equal(rows[1].reservedName,'COVER (3).jpg');
 assert.equal(rows.at(-1).reservedName,'COVER (5001).jpg');
 assert.equal(new Set(rows.map(row=>normalize(row.reservedName))).size,rows.length);
 reserve(rows[1]);
 assert.equal(rows[1].reservedName,'COVER (3).jpg');
 const fullwidth={file:{name:'cover．jpg'}};
 reserve(fullwidth);
 assert.equal(fullwidth.reservedName,'cover．jpg (2)');
}
const code = (await build({stdin: {resolveDir:process.cwd(),loader:'tsx',contents:`
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {useMediaPoolFileImport} from './src/media/useMediaPoolFileImport';
import {createImportContentIdentityHooks} from './src/media/importContentIdentity';
import {importSources, readImportSettings} from './src/media/importOptions';
import {importMedia,transferDesktopLocalMedia} from './src/media/upload';
function mountPool(options) {
  const root = createRoot(document.createElement('div'));
  let pool;
  function Harness({projectId}){pool=useMediaPoolFileImport({...options,projectId});return null}
  function render(projectId) {
    flushSync(()=>root.render(<Harness projectId={projectId}/>));
    return {...pool,render,unmount:()=>root.unmount()};
  }
  return render('initial');
}
Object.assign(window,{mountPool,importMedia,importSources,readImportSettings,transferDesktopLocalMedia,createImportContentIdentityHooks});
`},bundle:true,write:false,platform:'browser',jsx:'automatic',define:{'import.meta.url':'"about:blank"','import.meta.env':'{}','process.env.NODE_ENV':'"production"'}})).outputFiles[0].text;
(async()=>{
 const browser=await chromium.launch({channel:'chrome'});
 try {
 const page=await browser.newPage({viewport:{width:1000,height:800}});
 page.setDefaultTimeout(5000);
 const errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 await page.setContent('<body style="font-family:Microsoft YaHei,sans-serif;color-scheme:dark;background:#101010"></body>');
 await page.addScriptTag({content:code});
 await page.evaluate(()=>{

   window.waiting=[];window.log=[];window.folders=[];
   window.pool=mountPool({assets:[{name:'a.mp4',sourceSize:1,sourceModifiedAt:1}],
     onImport:async(file,progress,life)=>{
       if(window.hold)await new Promise(ok=>waiting.push(ok));
       if(file.name==='fail.mp4' && !window.failed){window.failed=true;throw Error('模拟失败')}
       log.push(file.name);progress(1);life.onPlaceholder({id:file.name});return {id:file.name};
     }, onMoveAssets:()=>{},onCreateFolder:(name,_parent)=>{folders.push(name);return name},setError:()=>{},t:s=>s});
   window.file=(name,time=2)=>new File(['x'],name,{lastModified:time});
   window.item=(name,items)=>({webkitGetAsEntry:()=>({isDirectory:true,name,createReader(){
     const entries=items.map(f=>f.webkitGetAsEntry?f.webkitGetAsEntry():{name:f.name,isFile:true,file:cb=>cb(f)});
     return {readEntries:cb=>cb(entries.splice(0,100))};
   }})});
   return pool.handleDrop({items:[item('A',[file('a.mp4'),file('tag.xmp'),item('B',[file('b.wav'),file('c.mp4')])]),
     item('C',[file('a.mp4',1),file('fail.mp4')])]});
 });
 const ui=id=>page.locator('dialog #'+id);
 const click=id=>ui(id).click();
 const info=()=>ui('info').textContent();
 async function preview(name) {
   if(process.env.AGENTEDITING_PREVIEW) await page.locator('dialog').screenshot({path:path.resolve('.tmp',name+'.png')});
   assert.equal(await page.locator('dialog main').evaluate(node=>node.scrollWidth<=node.clientWidth),true);
 }
 assert.match(await info(),/5 项/, 'matching browser metadata alone must not suppress a file');
 assert.equal(await ui('storageChoice').isVisible(),false);
 assert.equal(await ui('onDemand').isChecked(),true);
 assert.equal(await page.evaluate(()=>folders.length),0);
 await page.getByText('A',{exact:true}).click();
 await page.getByText('B',{exact:true}).click();
 await preview('folder-list');
 await page.setViewportSize({width:390,height:720});
 await preview('folder-compact');
 await page.setViewportSize({width:1000,height:800});
 await page.getByLabel('b.wav',{exact:false}).uncheck();
 assert.match(await info(),/4 项/);
 await ui('query').fill('fail');
 assert.match(await info(),/1 项/);
 await ui('query').fill('');
 await click('start');
 await page.getByText('重试失败项',{exact:true}).waitFor();
 await click('start');
 await page.getByText('导入完成',{exact:true}).waitFor();
 assert.deepEqual(await page.evaluate(()=>log),['a (2).mp4','c.mp4','a (3).mp4','fail.mp4']);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 await page.evaluate(()=>pool.pickDirectory());
 await preview('folder-empty');
 // Both drag events must be captured before the first directory reader completes.
 await page.evaluate(()=>{
    const drop=dataTransfer=>document.querySelector('dialog').ondrop({preventDefault(){},stopPropagation(){},dataTransfer});
    let read=false;
    drop({items:[{webkitGetAsEntry:()=>({name:'Slow',isDirectory:true,createReader:()=>({
      readEntries:cb=>{if(read)return cb([]);read=true;window.finishRead=()=>cb([{isFile:true,name:'slow.mov',file:ok=>ok(file('slow.mov'))}])}
    })})}]});
    drop({files:[file('later.wav')]});
 });
 await page.waitForFunction(()=>!!window.finishRead);
 await page.evaluate(()=>finishRead());
 await page.waitForFunction(()=>!document.querySelector('dialog div').shadowRoot.getElementById('start').disabled);
 assert.match(await info(),/2 项/);
 await page.getByRole('button',{name:'移除 Slow'}).click();
 await page.evaluate(()=>{
   const drop=dataTransfer=>document.querySelector('dialog').ondrop({preventDefault(){},stopPropagation(){},dataTransfer});
   const a=file('a.mov'),b=file('b.mov');
   drop({items:[{getAsFile:()=>a},{webkitGetAsEntry(){throw Error('unavailable')},getAsFile:()=>null}],files:[a,b]});
   drop({items:[item('Slow',[file('again.mov')])]});
 });
 await page.getByText('Slow',{exact:true}).waitFor();
 assert.match(await info(),/4 项/);
 await click('clear');
 await page.evaluate(()=>{
    const movie=(name,mb)=>({name,size:mb*1048576,type:'',lastModified:1});
    const entries=[item('城市风光',[item('夜景',[movie('江边步道 · 延时摄影.mp4',342),movie('天桥车流.mov',168)]),movie('城市全景.mp4',489)]),
      item('采访素材',[movie('采访机位 A.mp4',398),movie('采访机位 B.mp4',260)]),
      item('环境音效',[movie('街道背景声.wav',21),movie('地铁进站.wav',12)])];
    document.querySelector('dialog').ondrop({preventDefault(){},stopPropagation(){},dataTransfer:{items:entries}});
 });
 await page.getByText('城市风光',{exact:true}).click();
 await page.getByText('夜景',{exact:true}).click();
 await page.getByLabel('天桥车流.mov',{exact:false}).uncheck();
 await page.mouse.move(0,0);
 await preview('example');
 await page.evaluate(()=>document.body.style.cssText+=';color-scheme:light;--cc-panel-alt:#fafafa;--cc-panel:#fff;--cc-hover:#eee;--cc-text:#222;--cc-text-muted:#555;--cc-border:#ddd;--cc-inset:#fff');
 await page.setViewportSize({width:390,height:720});
 await ui('loose').setInputFiles([{name:'城市风光'.repeat(12)+'.mp4',mimeType:'video/mp4',buffer:Buffer.from('x')}]);
 await preview('light');
 await page.setViewportSize({width:1000,height:800});
 await page.evaluate(()=>document.body.style.cssText='color-scheme:dark;font-family:Microsoft YaHei,sans-serif');
 await click('clear');
 await ui('dirs').setInputFiles(path.resolve('assets/branding'));
 await page.getByText('branding',{exact:true}).waitFor();
 assert.match(await info(),/3 项/);
 await ui('max').fill('0.1');
 assert.match(await info(),/0 项/);
 await ui('max').fill('');
 await page.getByText('图片',{exact:true}).click();
 assert.match(await info(),/0 项/);
 await page.getByText('图片',{exact:true}).click();
 await click('clear');
 await ui('loose').setInputFiles([{name:'clip.mp4',mimeType:'video/mp4',buffer:Buffer.from('a')},{name:'tags.xmp',mimeType:'',buffer:Buffer.from('b')}]);
 assert.match(await info(),/1 项/);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 await page.evaluate(()=>{
   log.length=0;window.hold=true;
   return pool.handleDrop({items:['Root1','Root2'].map((name,k)=>item(name,Array.from({length:250},(_,i)=>new File(['x'.repeat(i+1)],k+'-'+i+'.mov'))))});
 });
 assert.match(await info(),/500 项/);
 await click('start');await click('pause');
 await preview('folder-progress');
 assert.equal(await page.evaluate(()=>waiting.length),2);
 await page.evaluate(()=>{window.hold=false;waiting.splice(0).reverse().forEach(ok=>ok())});
 await click('stop');
 await page.getByText('继续导入未完成项').waitFor();
 assert.equal(await page.evaluate(()=>log.length),2);
 await click('start');
 await page.getByText('导入完成',{exact:true}).waitFor();
 assert.equal(await page.evaluate(()=>new Set(log).size),500);
 assert.equal(await page.evaluate(()=>log.length),500);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 await page.evaluate(()=>pool.pickFiles(Array.from({length:401},(_,i)=>file(i+'.mp4'))));
 assert.match(await info(),/401 项/);
 assert.equal(await page.locator('dialog .row').count(),200);
 await page.getByText(/再显示 200 项/).click();
 assert.equal(await page.locator('dialog .row').count(),400);
 await page.getByText(/再显示 1 项/).click();
 assert.equal(await page.locator('dialog .row').count(),401);
 await click('close');
 assert.equal(await page.evaluate(()=>log.length),500);
 await page.waitForSelector('dialog',{state:'detached'});
 // Fail one normalization, retry after the same-size file was imported.
 await page.evaluate(()=>{
   const state=window.testState={assets:[],merged:[],moves:[],frames:[]};
   const identity=createImportContentIdentityHooks({
     getAssets:()=>state.assets, onCanonical:(asset,id)=>state.merged.push([id,asset.id])
   });
   const hash='a'.repeat(64);
   window.duplicates=mountPool({assets:[],onCreateFolder:n=>n,onMoveAssets:([id],parent)=>state.moves.push([id,parent]),setError:()=>{},t:s=>s,
     onImport:async(file,progress,life)=>{
       const asset={id:file.name,kind:'video',src:'/media/uploads/example.mp4',sourceContentHash:hash};
       life.onPlaceholder(asset);
       const match=identity.resolveCanonicalAsset(hash,asset.id);
       if(match){identity.onCanonical(match,asset.id);return match}
       if(file.name==='first.mp4')throw Error('transcode failed');
       if(!life.deferVideoFrames)state.frames.push(asset.id);
       state.assets.push(asset);
       return asset;
     }});
 });
 await page.evaluate(()=>duplicates.handleDrop({items:[item('Left',[file('first.mp4')]),item('Right',[file('second.mp4')])]}));
 await click('start');
 await page.getByText('重试失败项',{exact:true}).waitFor();
 assert.deepEqual(await page.evaluate(()=>testState.frames),[]);
 assert.deepEqual(await page.evaluate(()=>testState.assets.map(a=>a.id)),['second.mp4']);
 assert.match(await info(),/累计成功 1 · 失败 1/);
 await click('start');
 await page.getByText('导入完成',{exact:true}).waitFor();
 assert.match(await ui('stage').innerText(),/新增 1 项 · 合并 1 项/);
 assert.deepEqual(await page.evaluate(()=>testState.moves.filter(([id])=>id==='second.mp4').map(m=>m[1])),['Right','Right']);
 assert.deepEqual(await page.evaluate(()=>testState.merged),[['first.mp4','second.mp4']]);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 await page.evaluate(()=>{
   testState.assets=[];
   return duplicates.handleDrop({items:[item('Original',[file('original.mp4')])]});
 });
 await ui('onDemand').uncheck();
 await click('start');
 await page.getByText('导入完成',{exact:true}).waitFor();
 assert.deepEqual(await page.evaluate(()=>testState.frames),['original.mp4']);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 // Desktop reference needs the original File. A copy must have no native path.
 await page.evaluate(()=>{
   window.openChatCutDesktop={getPathForFile:()=>'/media/local.mp4',importLocalMedia:()=>{}};
   window.paths=[];
   window.localFile=file('local.mp4');
   window.storagePool=mountPool({assets:[],onCreateFolder:n=>n,onMoveAssets:()=>{},setError:()=>{},t:s=>s,
     onImport:async f=>{paths.push([f===localFile,f.name,f.size,f.lastModified,!!importSources.get(f)?.copy]);return {id:f.name}}});
 });
 for(const mode of ['auto','copy']){
   await page.evaluate(()=>storagePool.handleDrop({items:[item('Folder',[localFile])]}));
   assert.equal(await ui('storage').inputValue(),'auto');
   await ui('storage').selectOption(mode);
   await click('start');
   await page.getByText('导入完成',{exact:true}).waitFor();
   await click('close');
   await page.waitForSelector('dialog',{state:'detached'});
 }
 assert.deepEqual(await page.evaluate(()=>paths),[[true,'local.mp4',1,2,false],[false,'local.mp4',1,2,true]]);
 await page.evaluate(()=>{delete window.openChatCutDesktop});
 // Reuse native registration with the source File, including renamed duplicates.
 await page.evaluate(()=>{
   window.openChatCutDesktop={getPathForFile:()=>'',importLocalMedia:()=>null};
   return storagePool.handleDrop({items:[item('Pathless',[localFile])]});
 });
 assert.equal(await ui('start').isDisabled(),true,'desktop auto must not silently upload pathless files');
 await ui('storage').selectOption('copy');
 assert.equal(await ui('start').isDisabled(),false);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 await page.evaluate(()=>{delete window.openChatCutDesktop});
 // A missing native result must never fall through to upload in strict mode.
 await page.addScriptTag({content:`{
   window.checkReference=async()=>{
     const original=file('same.mp4'),display=new File([original],'same (2).mp4');
     importSources.set(display,{original,strict:true});
     let uploads=0,correct=false;
     const upload=async()=>{uploads++;return {src:'copy'}};
     const ref=await transferDesktopLocalMedia(display,{importLocalMedia:async f=>{
       correct=f===original;
       return {src:'reference',storedName:'video.mp4'};
     }},upload);
     let error='';
     try {await transferDesktopLocalMedia(display,{importLocalMedia:async()=>null},upload)} catch(e){error=e.message}
     importSources.set(display,{copy:true});
     let registrations=0;
     const copy=await transferDesktopLocalMedia(display,{importLocalMedia:async()=>{registrations++;return {src:'reference'}}},upload);
     return [correct,ref.src,uploads,error,copy.src,registrations];
   };
 }`});
 assert.deepEqual(await page.evaluate(()=>checkReference()),[true,'reference',1,'无法建立原片引用，未上传副本','copy',0]);
 // The isolated about:blank document has no persistent storage.
 await page.evaluate(()=>{
   Object.defineProperty(window,'localStorage',{configurable:true,value:{
     getItem:key=>key==='agentediting.import.v1'?window.preference:null
   }});
   window.preference=JSON.stringify({total:3,videos:1,storage:'reference'});
   window.openChatCutDesktop={getPathForFile:()=>'',importLocalMedia:()=>{}};
   return storagePool.handleDrop({items:[item('NoPath',[localFile])]});
 });
 assert.equal(await ui('storage').inputValue(),'reference');
 assert.equal(await ui('start').isDisabled(),true);
 assert.match(await ui('status').innerText(),/无法获取原片路径/);
 assert.equal(await page.evaluate(()=>paths.length),2);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 await page.evaluate(()=>{
   window.openChatCutDesktop={getPathForFile:()=>''};
   return storagePool.pickFiles([localFile]);
 });
 assert.equal(await ui('storage').inputValue(),'reference');
 assert.equal(await ui('start').isDisabled(),true);
 assert.match(await ui('status').innerText(),/需要桌面接口/);
 await ui('storage').selectOption('copy');
 assert.equal(await ui('start').isDisabled(),false);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 await page.evaluate(()=>{
   delete window.openChatCutDesktop;
   window.preference=JSON.stringify({total:3,videos:1,storage:'auto'});
   window.hold=true;
   return pool.handleDrop({items:[item('Custom',['1.mp4','2.mp4','3.wav','4.wav','5.wav'].map((n,i)=>new File(['x'.repeat(i+1)],n)))]});
 });
 assert.match(await ui('status').innerText(),/并发 3（视频 1）/);
 await click('start');
 await click('pause');
 assert.equal(await page.evaluate(()=>waiting.length),3);
 await page.evaluate(()=>{window.hold=false;waiting.splice(0).forEach(ok=>ok())});
 await page.getByText('已暂停',{exact:true}).waitFor();
 assert.deepEqual(await page.evaluate(()=>log.slice(500).sort()),['1.mp4','3.wav','4.wav']);
 await click('pause');
 await page.getByText('导入完成',{exact:true}).waitFor();
 assert.equal(await page.evaluate(()=>log.splice(500).length),5);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 assert.deepEqual(await page.evaluate(()=>{
   window.preference='{"total":1,"videos":4,"storage":"bad"}';
   const clamped=readImportSettings();
   window.preference='{bad';
   return [clamped,readImportSettings()];
 }),[{scan:32,total:1,videos:1,storage:'auto'},{scan:32,total:4,videos:2,storage:'auto'}]);
 async function enterLimit(id,value) {
   await ui(id).fill(value);
   await ui(id).press('Enter');
 }
 // Raise limits during a held batch, then lower them without cancelling live jobs.
 await page.evaluate(()=>{
   window.preference=JSON.stringify({total:32,videos:16,storage:'auto'});
   window.hold=true;
   return pool.pickFiles(Array.from({length:48},(_,i)=>new File(['x'.repeat(i+1)],i+(i<24?'.mp4':'.wav'))));
 });
 assert.match(await ui('status').innerText(),/并发 32（视频 16）/);
 await enterLimit('scanLimit','999');
 assert.equal(await ui('scanLimit').inputValue(),'128');
 await click('start');
 await page.waitForFunction(()=>waiting.length===32);
 await enterLimit('totalLimit','8');
 assert.equal(await ui('videoLimit').inputValue(),'8');
 await page.evaluate(()=>waiting.splice(0,24).forEach(ok=>ok()));
 assert.equal(await page.evaluate(()=>waiting.length),8);
 await enterLimit('totalLimit','32');
 await page.waitForFunction(()=>waiting.length===24);
 await enterLimit('videoLimit','16');
 await page.evaluate(()=>{window.hold=false;waiting.splice(0).forEach(ok=>ok())});
 await page.getByText('导入完成',{exact:true}).waitFor();
 const batch=await page.evaluate(()=>log.splice(500));
 assert.equal(batch.length,48);
 assert.equal(batch.slice(0,32).filter(name=>name.endsWith('.mp4')).length,16);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 await page.evaluate(()=>{
   window.preference=JSON.stringify({total:16,videos:2,storage:'auto'});
   window.hold=true;
   return pool.pickFiles(Array.from({length:20},(_,i)=>new File(['x'.repeat(i+1)],i+'.mp4')));
 });
 await click('start');
 await page.waitForFunction(()=>waiting.length===2);
 await enterLimit('videoLimit','16');
 await page.waitForFunction(()=>waiting.length===16);
 await enterLimit('totalLimit','999');
 await enterLimit('videoLimit','999');
 assert.equal(await ui('totalLimit').inputValue(),'512');
 assert.equal(await ui('videoLimit').inputValue(),'256');
 await enterLimit('videoLimit','');
 assert.equal(await ui('videoLimit').inputValue(),'256');
 await page.evaluate(()=>{window.hold=false;waiting.splice(0).forEach(ok=>ok())});
 await page.getByText('导入完成',{exact:true}).waitFor();
 assert.equal(await page.evaluate(()=>log.splice(500).length),20);
 assert.equal(await page.evaluate(()=>readImportSettings().videos),2);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 await page.evaluate(()=>{
   window.preference=JSON.stringify({total:512,videos:256,storage:'auto'});
   window.hold=true;
   return pool.pickFiles(Array.from({length:540},(_,i)=>new File(['x'.repeat(i+1)],i+(i<270?'.mp4':'.wav'))));
 });
 await click('start');
 await page.waitForFunction(()=>waiting.length===512);
 await page.waitForFunction(()=>document.querySelector('dialog div').shadowRoot.getElementById('throughput').textContent.includes('待派发 28 项'));
 assert.match(await ui('throughput').innerText(),/项.秒/);
 await page.evaluate(()=>{window.hold=false;waiting.splice(0).forEach(ok=>ok())});
 await page.getByText('导入完成',{exact:true}).waitFor();
 const high=await page.evaluate(()=>log.splice(500));
 assert.equal(new Set(high).size,540);
 assert.equal(high.slice(0,512).filter(name=>name.endsWith('.mp4')).length,256);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 // Small file selections and loose drops must not bypass the shared dialog.
 await page.evaluate(()=>{
   window.preference=JSON.stringify({total:1,videos:1,storage:'reference'});
   window.openChatCutDesktop={getPathForFile:f=>f.pathForTest,importLocalMedia:()=>null};
   window.source=(dir,content='x',time=1)=>{
     const f=new File([content],'same.mp4',{lastModified:time});
     f.pathForTest='D:/'+dir+'/same.mp4';
     return f;
   };
   window.direct=[];
   window.directPool=mountPool({assets:[{name:'same.mp4',originalFilePath:'D:\\known\\same.mp4',sourceSize:1,sourceModifiedAt:1}],
     onCreateFolder:n=>n,onMoveAssets:()=>{},setError:()=>{},t:s=>s,
     onImport:async(f,progress,life)=>{
       direct.push(f.name);
       life.onPlaceholder({id:f.name});
       if(window.hold)await new Promise(ok=>waiting.push(ok));
       return {id:f.name};
     }});
   return directPool.handleDrop({files:[file('missing.mp4')],items:[]});
 });
 assert.deepEqual(await page.evaluate(()=>direct),[]);
 assert.equal(await ui('storage').inputValue(),'reference');
 assert.equal(await ui('start').isDisabled(),true);
 assert.match(await ui('status').innerText(),/无法获取原片路径/);
 assert.deepEqual(await page.evaluate(()=>direct),[]);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 await page.evaluate(()=>directPool.handleDrop({items:[
    item('A',[source('A')]),item('B',[source('B','y')]),item('again',[source('A')]),
    item('known',[source('known')]),item('changed',[source('known','z',2)])
 ]}));
 assert.match(await ui('status').innerText(),/匹配 3 \/ 5 项.*疑似重复 2 项/);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 for(const route of ['pickFiles','handleDrop']){
   await page.evaluate(route=>{
     window.hold=true;
     direct.length=0;
     const files=[source('A'),source('B','yy'),source('C','zzz'),file('extra.xmp')];
     return directPool[route](route==='pickFiles'?files:{items:[],files});
   },route);
   assert.match(await ui('status').innerText(),/匹配 3 \/ 3 项 · 已过滤 1 项/);
   await click('start');
   assert.equal(await page.evaluate(()=>waiting.length),1);
   await page.evaluate(()=>{window.hold=false;waiting.shift()()});
   await page.getByText('导入完成',{exact:true}).waitFor();
   assert.equal(await page.evaluate(()=>direct.length),3);
   await click('close');
   await page.waitForSelector('dialog',{state:'detached'});
 }
 await page.evaluate(()=>{delete window.openChatCutDesktop;window.preference=null});
 await page.evaluate(()=>directPool.handleDrop({items:[item('A',[source('A')]),item('B',[source('B','y')])]}));
 assert.match(await ui('status').innerText(),/匹配 2 \/ 2 项.*疑似重复 0 项/);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 // Separate browser picks can share every metadata field but have different content.
 await page.evaluate(async()=>{
   await directPool.pickDirectory();
   const dialog=document.querySelector('dialog');
   for(const f of [source('A'),source('B','y')]){
     dialog.ondrop({preventDefault(){},stopPropagation(){},dataTransfer:{files:[f]}});
     await new Promise(resolve=>setTimeout(resolve,0));
   }
 });
 assert.match(await ui('status').innerText(),/匹配 2 \/ 2 项.*疑似重复 0 项/);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 // Saturate both limits, finish out of order and resume without retrying successes.
 await page.evaluate(()=>{
   window.hold=true;
   return pool.handleDrop({items:[item('Mixed',['1.mp4','2.mp4','3.mp4','4.wav','5.wav'].map((n,i)=>new File(['x'.repeat(i+1)],n)))]});
 });
 await click('start');
 await click('pause');
 assert.equal(await page.evaluate(()=>waiting.length),4);
 await page.evaluate(()=>waiting.splice(0).reverse().forEach(ok=>ok()));
 await page.getByText('已暂停',{exact:true}).waitFor();
 assert.equal(await ui('percent').innerText(),'80%');
 await page.evaluate(()=>{window.hold=false});
 await click('pause');
 await page.getByText('导入完成',{exact:true}).waitFor();
 assert.deepEqual(await page.evaluate(()=>log.splice(500).sort()),['1.mp4','2.mp4','3.mp4','4.wav','5.wav']);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 // With the third video waiting, a later audio file finishes before stop.
 // Two equal-size files with distinct content must both survive resume.
 await page.evaluate(()=>{
   window.hold=true;
   return pool.handleDrop({items:[item('Stop',[
     new File(['a'],'a.mov'),new File(['bb'],'b.mov'),new File(['ccc'],'c.mov'),
     new File(['dddd'],'d.wav'),new File(['eeee'],'e.wav')
   ])]});
 });
 await click('start');
 assert.equal(await page.evaluate(()=>waiting.length),3);
 await click('stop');
 await page.evaluate(()=>{window.hold=false;waiting.splice(0).reverse().forEach(ok=>ok())});
 await page.getByText('继续导入未完成项').waitFor();
 assert.deepEqual(await page.evaluate(()=>log.slice(500).sort()),['a.mov','b.mov','d.wav']);
 await click('start');
 await page.getByText('导入完成',{exact:true}).waitFor();
 assert.deepEqual(await page.evaluate(()=>log.splice(500).sort()),['a.mov','b.mov','c.mov','d.wav','e.wav']);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 await page.evaluate(()=>{
   const button=document.createElement('button');
   button.id='upload'; button.onclick=()=>pool.pickDirectory('destination');
   document.body.append(button);
 });
 await page.click('#upload');
 const chooser=page.waitForEvent('filechooser');
 await click('folder');
 await (await chooser).setFiles(path.resolve('assets/branding'));
 await page.getByText('branding',{exact:true}).waitFor();
 await ui('loose').setInputFiles({name:'external.mp4',mimeType:'video/mp4',buffer:Buffer.from('test')});
 assert.match(await info(),/4 项/);
 await click('start');
 await page.getByText('导入完成',{exact:true}).waitFor();
 assert.equal(await page.evaluate(()=>log.length),504);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 await page.click('#upload');
 page.once('dialog',d=>d.accept());
 await ui('loose').setInputFiles({name:'caption.srt',mimeType:'text/plain',buffer:Buffer.from('test')});
 await page.waitForSelector('dialog',{state:'detached'});
 assert.equal(await page.evaluate(()=>log.at(-1)),'caption.srt');
 page.once('dialog',d=>d.accept());
 await page.evaluate(()=>pool.handleDrop({files:[file('notes.md'),file('data.json'),file('rows.csv')]}));
 assert.deepEqual(await page.evaluate(()=>log.slice(-3)),['notes.md','data.json','rows.csv']);
 await page.evaluate(()=>{
   window.preference=JSON.stringify({scan:8});
   window.activeReads=window.maxReads=0;
   window.showDirectoryPicker=()=>new Promise(ok=>window.finishPicker=()=>ok({
     kind:'directory',name:'Scan',async *entries(){
       for(let i=0;i<40;i++){
         const name=i+'.mp4';
         yield [name,{name,kind:'file',async getFile(){
           maxReads=Math.max(maxReads,++activeReads);
           await new Promise(resolve=>setTimeout(resolve,10-(i%8)));
           activeReads--;
           return new File(['item'],name);
         }}];
       }
       yield ['sidecar.xmp',{name:'sidecar.xmp',kind:'file',getFile(){throw Error('unnecessary read')}}];
     }
   }));
 });
 await page.click('#upload');
 await click('folder');
 assert.match(await ui('status').innerText(),/正在.*目录/);
 await page.evaluate(()=>finishPicker());
 await page.getByText('Scan',{exact:true}).waitFor();
 assert.equal(await page.evaluate(()=>maxReads),8);
 assert.match(await ui('status').innerText(),/匹配 40 .*已过滤 1 项/);
 await page.getByText('Scan',{exact:true}).click();
 await page.locator('dialog .row').first().waitFor();
 assert.deepEqual(await page.locator('dialog .row').evaluateAll(rows=>rows.map(r=>r.innerText.match(/\d+\.mp4/)[0])),
   Array.from({length:40},(_,i)=>i+'.mp4'));
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 await page.evaluate(()=>{delete window.showDirectoryPicker;});
 await verifyImportLifecycle(page,code);
 assert.deepEqual(errors,[]);
 console.log('通过：Chromium 目录筛选、附件过滤、同名保护、失败重试、暂停取消及续导、500 项多目录导入、宿主重复合并与转码失败、混合队列补位、按需抽帧开关、引用与复制、自定义并发和无路径拦截。');
 }finally{await browser.close()}
})().catch(error=>{console.error(error);process.exitCode=1});
