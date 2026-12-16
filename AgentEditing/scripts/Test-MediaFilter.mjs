// 读取实际发布文件，模拟 React 回调和文件对象，不连接用户工程。
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const bundle = readFileSync(new URL('../.local/OpenChatCut/resources/dist/assets/Editor-CAoKkbHi.js', import.meta.url),'utf8');
function fragment(from,to) {
    const start=bundle.indexOf(from), end=bundle.indexOf(to,start);
    assert.ok(start>=0 && end>start,from);
    return bundle.slice(start,end);
}
const code = fragment('var qc=5,Jc=5,Yc=', 'function el(')
    + fragment('function mI(e={}){return{files:[]','function PI(');
const preview = fragment('_e=async e=>{if(e.length&&!te)',',ve=');
const noop=()=>{};
const hooks={useState:()=>[false,noop],useRef:()=>({current:null}),useEffect:()=>{},useCallback:f=>f};
const imported=[], moves=[], notices=[];
const onImport=async file=>{imported.push(file.name);return {id:file.name}};
const win={};
// Browser tests exercise the dialog itself. This test checks routing without a DOM.
const dialogs=[];
const api=Function('Y','window','r','L','te','ZN','route',
    code+';agentFolderImport=route;const '+preview+';return {NI,G:_e}')(
    hooks,win,onImport,noop,false,e=>{throw e},host=>dialogs.push(host));
const pool=api.NI({onImport,onMoveAssets:([id],folder)=>moves.push([id,folder]),
    onCreateFolder:name=>name,setError:e=>notices.push(e),t:(_,args)=>args.n});
const file=name=>({name,type:''});
const mixed=['a.xmp','b.MP4','c.json','d.wav','e.png','f.gif','g.svg','h.xml','i.srt','j.txt'].map(file);
const expected=['b.MP4','d.wav','e.png','f.gif','g.svg'];
await pool.pickFiles(mixed,'folder');
await pool.handleDrop({files:mixed},'folder');
assert.equal(dialogs.length,2);
for(const dialog of dialogs){
    assert.equal(dialog.parent,'folder');
    assert.deepEqual(dialog.transfer.files,mixed);
}
assert.deepEqual(imported,[]);
await api.G(mixed);
assert.deepEqual(imported.splice(0),expected);
await pool.pickFiles([file('only.xmp')]);
assert.equal(Number(notices.at(-1)),1);
assert.deepEqual(imported,[]);
win.confirm=()=>false;
await pool.pickFiles([file('script.txt')]);
assert.deepEqual(imported,[]);
win.confirm=()=>true;
await pool.pickFiles([file('sub.srt')]);
await pool.handleDrop({files:[file('script.txt')]});
await pool.pickFiles([file('metadata.json')]);
assert.deepEqual(imported.splice(0),['sub.srt']);
console.log("通过：多选、拖放、预览区、纯附件、可选文档。目录流程见 Test-FolderImport.cjs");
