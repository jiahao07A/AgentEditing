import assert from 'node:assert/strict';
import { createNameAllocator } from './importQueue.ts';
import { normalizeMediaName } from './mediaImportConflict.ts';

export function verifyImportNames() {
  const reserve = createNameAllocator([{ name: 'cover (2).jpg' }]);
  const rows = Array.from({ length: 5000 }, (_, i) =>
    ({ file: { name: i % 2 ? 'COVER.jpg' : 'cover.jpg', size: i + 1 } }));
  rows.forEach(reserve);
  assert.equal(rows[0].reservedName, 'cover.jpg');
  assert.equal(rows[1].reservedName, 'COVER (3).jpg');
  assert.equal(rows.at(-1).reservedName, 'COVER (5001).jpg');
  assert.equal(new Set(rows.map(row => normalizeMediaName(row.reservedName))).size, rows.length);
  reserve(rows[1]);
  assert.equal(rows[1].reservedName, 'COVER (3).jpg');
  const fullwidth = { file: { name: 'cover．jpg' } };
  reserve(fullwidth);
  assert.equal(fullwidth.reservedName, 'cover．jpg (2)');
}

export async function verifyLimits(page,ui,click) {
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
 await page.getByText('高级设置',{exact:true}).click();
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
}

export async function verifyWatch(page,ui,click,info) {
 await page.evaluate(()=>{
   window.attempts=[]; window.uploaded=[];
   window.openChatCutDesktop={getPathForFile:f=>f.desktopPath,importLocalMedia:()=>{}};
   window.watchPool=mountPool({
     assets:[],folders:[{id:'destination',name:'目标'}],onMoveAssets:()=>{},setError:()=>{},t:s=>s,
     onCreateFolder:(name,parent)=>parent+'/'+name,
     onImport:async f=>{uploaded.push(f.name);return {id:f.name}},
     directoryImport:{startSelected:async (selection, placement)=>{
       attempts.push({policy:selection.policy,depth:selection.depth,
         target:placement.target('目录',{folders:['子目录']})});
       if (attempts.length===2) throw new Error('目录重叠，请选择其他位置');
       return attempts.length>2;
     }},
   });
   const local=(name,path)=>Object.assign(file(name),{desktopPath:path});
   const clip=()=>local('片段.mp4','D:/目录/子目录/片段.mp4');
   return watchPool.handleDrop({items:[
     item('空目录',[]), item('仅附件',[local('info.xmp','D:/仅附件/info.xmp')]),
     item('目录',[item('子目录',[clip()]),local('跳过.wav','D:/目录/跳过.wav'),
       Object.assign(new File([], '空.svg'),{desktopPath:'D:/目录/空.svg'})]),
     item('子目录',[clip()]),{getAsFile:clip},{getAsFile:()=>local('移除.mp4','D:/移除.mp4')},
   ]},'destination');
 });
 assert.equal(await ui('watchRoot').inputValue(),'');
 assert.match(await ui('target').innerText(),/目标/);
 assert.match(await ui('watchRoot').innerText(),/空目录/);
 assert.match(await ui('watchRoot').innerText(),/仅附件/);
 await page.getByRole('button',{name:'移除 移除.mp4'}).click();
 await ui('dedup').uncheck();
 await page.getByText('音频',{exact:true}).click();
 assert.match(await info(),/1 项/);
 await ui('storage').selectOption('copy');
 await ui('watchRoot').selectOption('目录');
 await ui('max').fill('2');
 assert.equal(await ui('start').innerText(),'导入并开启监听');
 await click('start');
 await page.getByText('重试开启监听',{exact:true}).waitFor();
 assert.match(await ui('status').innerText(), /未确认监听目录/);
 await click('start');
 await page.getByText(/目录重叠/).waitFor();
 await click('start');
 await page.getByText(/监听已开启/).waitFor();
 assert.deepEqual(await page.evaluate(()=>uploaded),['片段.mp4']);
 const watched=await page.evaluate(()=>attempts);
 assert.equal(watched.length,3);
 assert.notEqual(watched[0].policy.requestId,watched[1].policy.requestId);
 assert.deepEqual(watched[0].policy.baseline,watched[1].policy.baseline);
 assert.equal(watched[0].depth,2);
 assert.deepEqual(watched[0].policy.baseline.sort(),['子目录/片段.mp4','跳过.wav','空.svg'].sort());
 assert.equal(watched[0].policy.copy,true);
 assert.equal(watched[0].policy.maxBytes,2097152);
 assert.ok(!watched[0].policy.kinds.includes('audio'));
 assert.equal(watched[0].target,'destination/目录/子目录');
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 // A new dialog never inherits the previous opt-in, even for the same source.
 await page.evaluate(()=>{
   window.nextDrop=()=>({items:[item('目录',[Object.assign(file('new.mp4'),{desktopPath:'D:/目录/new.mp4'})])]});
   return watchPool.handleDrop(nextDrop());
 });
 assert.equal(await ui('watchRoot').inputValue(),'');
 await click('start');
 await page.getByText('导入完成',{exact:true}).waitFor();
 assert.equal(await page.evaluate(()=>attempts.length),3);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 await page.evaluate(()=>watchPool.handleDrop(nextDrop()));
 await ui('watchRoot').selectOption('目录');
 await ui('all').uncheck();
 assert.equal(await ui('start').innerText(),'仅开启监听');
 await click('start');
 await page.getByText(/监听已开启/).waitFor();
 assert.deepEqual(await page.evaluate(()=>uploaded),['片段.mp4','new.mp4']);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 await page.evaluate(()=>mountPool({
   assets:[],onCreateFolder:n=>n,onMoveAssets:()=>{},setError:()=>{},t:s=>s,
   directoryImport:{activeWatch:{directoryName:'已监听'},startSelected:()=>{throw Error('must not replace watch')}},
 }).handleDrop(nextDrop()));
 assert.equal(await ui('watchRoot').isDisabled(),true);
 assert.match(await ui('watchHint').innerText(),/停止现有监听/);
 await click('close');
 await page.waitForSelector('dialog',{state:'detached'});
 await page.evaluate(()=>{delete window.openChatCutDesktop;});
}
