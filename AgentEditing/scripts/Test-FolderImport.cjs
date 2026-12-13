const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {chromium}=require(require.resolve('playwright',{paths:[__dirname,path.join(process.env.APPDATA||'.','npm/node_modules/@playwright/cli')]}));
const bundle=fs.readFileSync(path.join(__dirname,'../.local/OpenChatCut/resources/dist/assets/Editor-BtOEBOtc.js'),'utf8');
const part=(from,to)=>bundle.slice(bundle.indexOf(from),bundle.indexOf(to,bundle.indexOf(from)));
const code=part('var Oc=5,kc=5,Ac=','function Fc(')+part('function LM(e){return e.normalize','function VM(')+part('function ZP(){return{files:[]','function pF(');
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
   window.Y={useCallback:f=>f,useRef:()=>({}),useState:()=>[false,()=>{}]};
   window.log=[];window.folders=[];
   window.pool=fF({assets:[{name:'a.mp4',sourceSize:1,sourceModifiedAt:1}],
     onImport:async(file,progress,life)=>{
       if(window.hold)await new Promise(ok=>window.release=ok);
       if(file.name==='fail.mp4' && !window.failed){window.failed=true;throw Error('模拟失败')}
       log.push(file.name);progress(1);life.onPlaceholder({id:file.name});return {id:file.name};
     }, onMoveAssets:()=>{},onCreateFolder:(name,parent)=>{folders.push(name);return name},setError:()=>{},t:s=>s});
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
   if(process.env.AGENTEDITING_PREVIEW) await page.locator('dialog').screenshot({path:path.join(__dirname,'../.local/'+name+'.png')});
   assert.equal(await page.locator('dialog main').evaluate(node=>node.scrollWidth<=node.clientWidth),true);
 }
 assert.match(await info(),/4 项/);
 assert.equal(await page.evaluate(()=>folders.length),0);
 await page.getByText('A',{exact:true}).click();
 await page.getByText('B',{exact:true}).click();
 await preview('folder-list');
 await page.setViewportSize({width:390,height:720});
 await preview('folder-compact');
 await page.setViewportSize({width:1000,height:800});
 await page.getByLabel('b.wav',{exact:false}).uncheck();
 assert.match(await info(),/3 项/);
 await ui('query').fill('fail');
 assert.match(await info(),/1 项/);
 await ui('query').fill('');
 await click('start');
 await page.getByText('重试失败项',{exact:true}).waitFor();
 await click('start');
 await page.getByText('导入完成',{exact:true}).waitFor();
 assert.deepEqual(await page.evaluate(()=>log),['a (2).mp4','c.mp4','fail.mp4']);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 await page.evaluate(()=>pool.pickDirectory());
 await preview('folder-empty');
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
 await ui('dirs').setInputFiles(path.join(__dirname,'../.local/OpenChatCut/resources/dist/branding'));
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
   return pool.handleDrop({items:['Root1','Root2'].map((name,k)=>item(name,Array.from({length:250},(_,i)=>file(k+'-'+i+'.mov'))))});
 });
 assert.match(await info(),/500 项/);
 await click('start');await click('pause');
 await preview('folder-progress');
 await page.evaluate(()=>{window.hold=false;release()});
 await click('stop');
 await page.getByText('继续导入未完成项').waitFor();
 assert.equal(await page.evaluate(()=>log.length),1);
 await click('start');
 await page.getByText('导入完成',{exact:true}).waitFor();
 assert.equal(await page.evaluate(()=>new Set(log).size),500);
 assert.equal(await page.evaluate(()=>log.length),500);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 await page.evaluate(()=>pool.pickFiles(Array.from({length:401},(_,i)=>file(i+'.mp4'))));
 assert.match(await info(),/401 项/);
 await click('close');
 assert.equal(await page.evaluate(()=>log.length),500);
 await page.waitForSelector('dialog',{state:'detached'});
 // Use the toolbar's installed callback with the actual import hook and a simulated destination.
 const callback=part('onUpload:()=>I(Se),onPickFolder:',',onWatchFolder:R?');
 assert.ok(callback);
 assert.ok(bundle.includes('"aria-label":"导入文件或文件夹","data-tip":"导入文件或文件夹","aria-haspopup":"dialog",disabled:e.busy,onClick:e.onUpload'));
 await page.addScriptTag({content:`{
   const I=pool.pickDirectory,Se='destination',F=true;
   const button=document.createElement('button');
   button.id='upload'; button.onclick=({${callback}}).onUpload;
   document.body.append(button);
 }`});
 await page.click('#upload');
 const chooser=page.waitForEvent('filechooser');
 await click('folder');
 await (await chooser).setFiles(path.join(__dirname,'../.local/OpenChatCut/resources/dist/branding'));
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
 assert.deepEqual(errors,[]);
 console.log('通过：Chromium 目录筛选、附件过滤、同名保护、失败重试、暂停取消及续导、500 项多目录导入。');
 }finally{await browser.close()}
})().catch(error=>{console.error(error);process.exitCode=1});
