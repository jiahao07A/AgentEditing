// Injected into the pinned editor module. $c, DI, YN and KN are host functions.
const agentImportSources=new WeakMap();
function agentFolderImport(host) {
    if (document.querySelector('dialog[data-agent-folders]')) return;
    const dialog = document.createElement('dialog');
    dialog.dataset.agentFolders = '';
    dialog.setAttribute('aria-label','导入本地素材');
    dialog.style.cssText = 'width:min(820px,95vw);height:min(630px,93vh);padding:0;border:1px solid var(--cc-border,#363636);border-radius:6px;background:var(--cc-panel-alt,#212121);font-family:inherit;box-shadow:0 18px 50px rgba(var(--cc-shadow-rgb,0,0,0),.73);margin:auto;overflow:hidden';
    const shell = document.createElement('div');
    shell.style.height = '100%';
    dialog.append(shell);
    const root = shell.attachShadow({mode:'open'});
    root.innerHTML = /* TEMPLATE */ null;
    const el = id => root.getElementById(id);
    const desktop=globalThis.openChatCutDesktop;
    const canReference=agentImportDesktop();
    const {total:maxActive,videos:maxVideos,storage}=agentReadImportOptions();
    const requiresBridge=storage==='reference' && !canReference;
    if (canReference || requiresBridge) el('storage').value=storage;
    el('storageChoice').hidden=!canReference && !requiresBridge;
    const blocked=()=>!canReference && el('storage').value==='reference';
    if (canReference) el('dedup').parentElement.title='按原片路径、大小和修改时间判断';
    function copyMode() {
        return canReference && el('storage').value==='copy';
    }
    function storageHint() {
        if (blocked()) return '仅引用原片需要桌面接口。请重启桌面版或手动选择复制。';
        if (!canReference) return '浏览器会上传副本。可在桌面版引用原片。';
        if (copyMode()) return '新增素材会复制到工程。合并时沿用已有素材。';
        return el('storage').value==='reference'
            ? '原片只引用，无法引用时报错。请勿移动原片。转码和云备份设置仍适用于衍生文件。'
            : '请保留原片位置。无法读取路径时会复制。';
    }
    el('storage').onchange=render;
    const tree = el('tree');
    const paths = /* ICONS */ null;
    function icon(name,size=16) {
        const ns='http://www.w3.org/2000/svg';
        const svg=document.createElementNS(ns,'svg');
        const path=document.createElementNS(ns,'path');
        for (const [key,value] of Object.entries({width:size,height:size,viewBox:'0 0 24 24',
            'aria-hidden':true,fill:'none',stroke:'currentColor','stroke-width':1.7,
            'stroke-linecap':'round','stroke-linejoin':'round'})) svg.setAttribute(key,value);
        path.setAttribute('d',paths[name]);
        svg.append(path);
        return svg;
    }
    for (const [id,name] of Object.entries({folder:'folderPlus',files:'plus',clear:'trash',close:'x',search:'search'}))
        el(id).prepend(icon(name));
    const make = (parent,tag,text) => {
        const node = document.createElement(tag);
        if (text !== undefined) node.textContent = text;
        parent.append(node);
        return node;
    };
    const kinds = new Map();
    for (const [kind,title] of Object.entries({video:'视频',audio:'音频',image:'图片',gif:'GIF',svg:'SVG'})) {
        const label = make(el('types'),'label');
        const box = make(label,'input');
        box.type = 'checkbox';
        box.checked = true;
        label.append(title);
        kinds.set(kind,box);
    }
    const size = n => n < 1024 ? n+' B' : n < 1048576 ? (n/1024).toFixed(1)+' KB' :
        n >= 1073741824 ? (n/1073741824).toFixed(2)+' GB' : (n/1048576).toFixed(2)+' MB';
    // Keep paths in memory only. Metadata alone cannot distinguish two local directories.
    function sourceKey(name,bytes,time,path) {
        if (path) return JSON.stringify(['path',path.replaceAll('\\','/'),bytes,time]);
        return JSON.stringify(['file',KN(name),bytes,time]);
    }
    function fileKey(file) {
        let path;
        if (canReference) {
            try { path=desktop.getPathForFile(file); } catch {}
            // Unknown desktop paths must reach the selected storage policy.
            if (!path) return Symbol();
        }
        return sourceKey(file.name,file.size,file.lastModified,path);
    }
    const known=new Set(host.assets.map(a=>sourceKey(a.sourceFilename||a.name,a.sourceSize,a.sourceModifiedAt,a.originalFilePath)));
    const usedNames = new Set(host.assets.map(a=>KN(a.name)));
    const nextSuffix = new Map();
    const rows = [], expanded = new Set(), problems = [];
    let skipped=0, scanning=false, matched=[], running=false, paused=false, stopped=false, resume, generation=0;
    const folderIds = new Map(), roots = new Set();
    function distinctRoot(name) {
        let candidate=name, suffix=2;
        while (roots.has(KN(candidate))) candidate=name+' ('+(suffix++)+')';
        roots.add(KN(candidate));
        return candidate;
    }
    function add(file,path) {
        const kind = $c(file);
        if (!kinds.has(kind) || !file.size || /[\\/\0]/.test(file.name) ||
            (/\./.test(file.name) && !$c({name:file.name,type:''})) ||
            path.some(p=>!p || p==='.' || p==='..' || /[\\/\0]/.test(p))) { skipped++; return; }
        rows.push({file,path,kind,selected:true,key:fileKey(file),
            label:[...path,file.name].join('/')});
    }
    const yieldUI = () => new Promise(resolve=>setTimeout(resolve,0));
    const batches=[];
    async function scan(files,entries=[]) {
        if (running || !dialog.open) return;
        batches.push({files,entries});
        if (scanning) return;
        scanning=true;
        const token=++generation;
        render();
        let count=0;
        async function tick() {
            if (++count%200===0) {
                el('status').textContent='正在扫描 · 已检查 '+count+' 项';
                await yieldUI();
            }
        }
        async function visit(entry,path) {
            if (token!==generation) return;
            try {
                await tick();
                if (entry.isFile) {
                    const file=await new Promise((ok,fail)=>entry.file(ok,fail));
                    add(file,path);
                } else if (entry.isDirectory) {
                    const reader=entry.createReader();
                    const childPath=[...path,path.length?entry.name:distinctRoot(entry.name)];
                    while (token===generation) {
                        const batch=await new Promise((ok,fail)=>reader.readEntries(ok,fail));
                        if (!batch.length) break;
                        for (const child of batch) {
                            if (token!==generation) return;
                            await visit(child,childPath);
                        }
                    }
                }
            } catch { problems.push([...path,entry.name].join('/')); }
        }
        try {
            while (batches.length && token===generation) {
                const batch=batches.shift(), picked=new Map();
                for (const file of batch.files) {
                    if (token!==generation) return;
                    const path=(file.webkitRelativePath||file.name).split('/').slice(0,-1);
                    if (path.length) {
                        if (!picked.has(path[0])) picked.set(path[0],distinctRoot(path[0]));
                        path[0]=picked.get(path[0]);
                    }
                    add(file,path);
                    await tick();
                }
                for (const entry of batch.entries) await visit(entry,[]);
            }
        } finally {
            scanning=false;
            if (token===generation) render();
        }
    }
    // Capture all entries synchronously before the browser clears the drag data store.
    function collect(transfer) {
        const entries=[], files=[], fallback=Array.from(transfer.files||[]);
        const items=Array.from(transfer.items||[]).filter(item=>!item.kind || item.kind==='file');
        if (!items.length) return scan(fallback);
        for (const [index,item] of items.entries()) {
            let entry,file;
            try { entry=item.webkitGetAsEntry?.(); } catch {}
            if (entry) { entries.push(entry); continue; }
            try { file=item.getAsFile?.(); } catch {}
            // Only use positional fallback if every item has a corresponding File.
            if (!file && fallback.length===items.length) file=fallback[index];
            if (file) files.push(file);
            else problems.push('拖放项 '+(index+1));
        }
        return scan(files,entries);
    }

    function mark(box,items) {
        const n=items.reduce((s,r)=>s+Number(r.selected),0);
        box.checked=!!n && n===items.length;
        box.indeterminate=n>0 && n<items.length;
        box.disabled=!items.length;
    }
    function select(items,value) {
        for (const r of items) r.selected=value;
        render();
    }
    const visibleCounts=new Map();
    function branch(parent,items,depth) {
        const children=new Map(), leaves=[];
        for (const r of items) {
            const name=r.path[depth];
            if (!name) { leaves.push(r); continue; }
            if (!children.has(name)) children.set(name,[]);
            children.get(name).push(r);
        }
        for (const [name,list] of children) {
            const path=list[0].path.slice(0,depth+1).join('/');
            const details=make(parent,'details'), summary=make(details,'summary');
            summary.append(icon('chevronDown',14));
            const box=make(summary,'input');
            box.type='checkbox';
            box.setAttribute('aria-label',name);
            mark(box,list);
            box.onclick=e=>e.stopPropagation();
            box.onchange=()=>select(list,box.checked);
            summary.append(icon('folder'));
            make(summary,'span',name);
            make(summary,'small',list.filter(r=>r.selected).length+' / '+list.length+'  ·  '+size(list.reduce((n,r)=>n+r.file.size,0)));
            if (!depth) {
                const remove=make(summary,'button');
                remove.className='plain';
                remove.disabled=scanning;
                remove.title='移除 '+name;
                remove.setAttribute('aria-label',remove.title);
                remove.append(icon('x',14));
                remove.onclick=e=>{
                    e.preventDefault();
                    roots.delete(KN(name));
                    for (const key of visibleCounts.keys()) if (key===name || key.startsWith(name+'/')) visibleCounts.delete(key);
                    for (const key of expanded) if (key===name || key.startsWith(name+'/')) expanded.delete(key);
                    const keep=rows.filter(r=>r.path[0]!==name);
                    rows.length=0;
                    for (const r of keep) rows.push(r);
                    render();
                };
            }
            const content=make(details,'div');
            const open=()=>branch(content,list,depth+1);
            details.open=expanded.has(path);
            if (details.open) open();
            details.ontoggle=()=>{
                if (!details.isConnected) return;
                if (details.open) {
                    expanded.add(path);
                    if (!content.childElementCount) open();
                } else { expanded.delete(path); content.replaceChildren(); }
            };
        }
        if (!leaves.length) return;
        const key=leaves[0].path.join('/');
        const pageSize=200;
        let shown=0;
        function append(limit) {
            for (;shown<Math.min(limit,leaves.length);shown++) addLeaf(parent,leaves[shown]);
            if (shown>=leaves.length) return;
            const more=make(parent,'button','再显示 '+Math.min(pageSize,leaves.length-shown)+' 项（剩余 '+(leaves.length-shown)+' 项）');
            more.type='button';
            more.onclick=()=>{
                more.remove();
                visibleCounts.set(key,shown+pageSize);
                append(shown+pageSize);
            };
        }
        append(visibleCounts.get(key)??pageSize);
    }
    function addLeaf(parent,r) {
        const line=make(parent,'label');
        line.className='row';
        const box=make(line,'input');
        box.type='checkbox';
        box.checked=r.selected;
        box.onchange=()=>select([r],box.checked);
        line.append(icon(r.kind==='video'?'filePlay':r.kind==='audio'?'fileHeadphone':'image'));
        make(line,'span',r.file.name);
        make(line,'small',size(r.file.size));
    }
    function render() {
        const query=el('query').value.trim().toLowerCase(), max=Number(el('max').value)*1048576;
        const seen=new Set();
        let duplicates=0;
        matched=rows.filter(r=>{
            if (!kinds.get(r.kind).checked || (max>0 && r.file.size>max) || !r.label.toLowerCase().includes(query)) return false;
            // Browser metadata cannot distinguish different loose files. Let the host
            // compare their content, even if names, sizes and timestamps coincide.
            const batchKey=canReference ? r.key : r.file;
            if (el('dedup').checked && (known.has(r.key) || seen.has(batchKey))) { duplicates++;return false; }
            seen.add(batchKey);
            return true;
        });
        const selected=matched.filter(r=>r.selected);
        mark(el('all'),matched);
        const scroll=tree.scrollTop;
        tree.replaceChildren();
        branch(tree,matched,0);
        if (!matched.length) {
            const empty=make(tree,'div');
            empty.id='empty';
            empty.append(icon(rows.length?'search':'upload',32));
            make(empty,'strong',scanning?'正在读取目录…':rows.length?'没有匹配的素材':'拖入文件或多个文件夹');
            make(empty,'small',rows.length?'请调整搜索条件、类型或大小限制':'也可以用上方按钮分次添加，确认后再导入');
        }
        tree.scrollTop=scroll;
        el('status').textContent=scanning?'正在扫描…':!rows.length&&!skipped&&!problems.length?'支持视频、音频和图片，自动跳过附带数据文件。':'匹配 '+matched.length+' / '+rows.length+' 项 · 已过滤 '+skipped+' 项'+(el('dedup').checked?' · 疑似重复 '+duplicates+' 项':'')+
            (problems.length?' · 无法读取 '+problems.length+' 项（'+problems.slice(0,3).join('、')+'）':'');
        if (!scanning && selected.length) el('status').textContent+=' · 并发 '+maxActive+'（视频 '+maxVideos+'） · '+storageHint();
        el('info').textContent='将导入 '+selected.length+' 项 · '+size(selected.reduce((n,r)=>n+r.file.size,0));
        for (const id of ['clear','folder','files']) el(id).disabled=scanning;
        el('clear').disabled=scanning || !(rows.length || skipped || problems.length);
        el('start').disabled=scanning || !selected.length || blocked();
    }
    function destination(row) {
        let parent=host.parent;
        if (el('keep').checked) for (const name of row.path) {
            const id=JSON.stringify([parent??null,name]);
            if (!folderIds.has(id)) folderIds.set(id,host.create(name,parent));
            parent=folderIds.get(id);
        }
        return parent;
    }
    function reserveName(row) {
        if (row.reservedName) return;
        let name=row.file.name, normalized=KN(name);
        if (usedNames.has(normalized)) {
            const dot=name.lastIndexOf('.');
            const stem=dot>0?name.slice(0,dot):name, ext=dot>0?name.slice(dot):'';
            // Use the numbered form as the key: NFKC can turn a fullwidth dot into a period.
            const series=KN(stem+' (2)'+ext);
            let i=nextSuffix.get(series)??2;
            do {
                name=stem+' ('+(i++)+')'+ext;
                normalized=KN(name);
            } while (usedNames.has(normalized));
            nextSuffix.set(series,i);
        }
        usedNames.add(normalized);
        row.reservedName=name;
    }
    function uniqueFile(row) {
        const {file,reservedName:name}=row;
        if (!row.prepared) row.prepared=!copyMode() && name===file.name?file:new File([file],name,{type:file.type,lastModified:file.lastModified});
        return row.prepared;
    }
    // Host deduplication can see a hash before video normalization succeeds.
    // Equal bytes imply equal sizes. Release the next same-size file only on settlement.
    function schedule(queue) {
        const sizes=new Map(), video=[], other=[];
        let v=0, o=0;
        function ready(index) {
            (queue[index].kind==='video'?video:other).push(index);
        }
        queue.forEach((row,index)=>{
            reserveName(row);
            let group=sizes.get(row.file.size);
            if (!group) {
                group={indices:[],cursor:0};
                sizes.set(row.file.size,group);
                ready(index);
            }
            group.indices.push(index);
        });
        return {
            take(canVideo) {
                if (canVideo && v<video.length && (o===other.length || video[v]<other[o])) return queue[video[v++]];
                if (o<other.length) return queue[other[o++]];
            },
            release(row) {
                const group=sizes.get(row.file.size);
                if (++group.cursor<group.indices.length) ready(group.indices[group.cursor]);
            }
        };
    }
    const batchSize=50;
    const registered=new Set(host.assets.map(asset=>asset.id).filter(Boolean));
    let successes=0, merged=0;
    async function run(queue) {
        if (running || scanning || blocked() || !queue.length) return;
        running=true;
        paused=stopped=false;
        host.busy(true);
        host.report(null);
        dialog.style.height='min(242px,93vh)';
        for (const id of ['sources','filters','options','start','close','cancel']) el(id).hidden=true;
        for (const id of ['progress','stop','pause']) el(id).hidden=false;
        el('stage').textContent='正在导入';
        el('pause').textContent='暂停';
        el('stop').disabled=el('pause').disabled=false;
        tree.replaceChildren();
        const failed=[];
        const active=new Map(), remaining=new Set(queue);
        let done=0, videos=0, dispatcher, wake;
        function update() {
            let total=done;
            for (const job of active.values()) total+=job.ratio;
            const value=total/queue.length;
            el('bar').value=value;
            el('percent').textContent=Math.floor(value*100)+'%';
            el('info').textContent='本轮 '+done+' / '+queue.length+' · 处理中 '+active.size+' · 累计成功 '+successes+' · 失败 '+failed.length;
            host.progress(value);
        }
        async function importOne(row,job) {
            try {
                const strict=el('storage').value==='reference';
                if (strict && !desktop.getPathForFile(row.file)) throw Error('无法获取原片路径，请从桌面版重新选择文件夹');
                const file=uniqueFile(row);
                // Keep the File with its native path separate from the editor display name.
                if (el('storage').value==='copy') agentImportSources.set(file,{copy:true});
                else if (canReference) agentImportSources.set(file,{original:row.file,strict});
                let cancelled=false, asset;
                const errors=await DI({files:[file],targetFolderId:destination(row),
                    onImport:async (input,progress,lifecycle)=>{
                        try {
                            asset=await host.upload(input,progress,{
                                ...lifecycle,agentPool:true,agentDeferFrames:el('onDemand').checked
                            });
                            return asset;
                        }
                        catch (e) {cancelled=YN(e);throw e}
                    },onMoveAssets:(ids,parent)=>{
                        // A canonical match must stay in its original folder.
                        if (!registered.has(ids[0])) host.move(ids,parent);
                    },onProgress:ratio=>{
                        if (!active.has(row) || !Number.isFinite(ratio)) return;
                        job.ratio=Math.max(job.ratio,Math.min(0.99,ratio));
                        update();
                    }});
                if (cancelled) throw Error('已取消该文件');
                if (errors.length) throw errors[0];
                if (!asset?.id) throw Error('未收到素材编号');
                if (registered.has(asset.id)) merged++;
                registered.add(asset.id);
                remaining.delete(row);
                successes++;
            } catch (error) {
                failed.push(row);
                dialog.style.height='min(366px,93vh)';
                make(tree,'div',row.label+' · '+(error?.message||'导入失败'));
            } finally {
                agentImportSources.delete(row.prepared);
                active.delete(row);
                dispatcher.release(row);
                // Only one dispatcher waits, regardless of how long other jobs run.
                wake?.();
                wake=null;
                if (row.kind==='video') videos--;
                done++;
                update();
            }
        }
        update();
        try {
            dispatcher=schedule(queue);
            for (let index=0;index<queue.length && !stopped;) {
                if (paused) {
                    await Promise.all([...active.values()].map(job=>job.task));
                    if (!paused || stopped) continue;
                    el('stage').textContent='已暂停';
                    await new Promise(resolve=>{resume=resolve});
                    resume=null;
                    continue;
                }
                const row=active.size<maxActive && dispatcher.take(videos<maxVideos);
                if (!row) {
                    await new Promise(resolve=>{wake=resolve});
                    continue;
                }
                el('status').textContent='第 '+(Math.floor(index/batchSize)+1)+' / '+Math.ceil(queue.length/batchSize)+' 批 · '+row.label;
                const job={ratio:0};
                active.set(row,job);
                if (row.kind==='video') videos++;
                job.task=importOne(row,job);
                update();
                if (++index%batchSize===0) await yieldUI();
            }
            await Promise.all([...active.values()].map(job=>job.task));
        } finally {
            running=false;
            host.busy(false);
            host.progress(null);
            for (const id of ['pause','stop']) el(id).hidden=true;
            el('close').hidden=false;
            el('cancel').hidden=false;
            el('cancel').textContent='关闭';
        }
        el('status').textContent=done<queue.length?'已停止，剩余 '+(queue.length-done)+' 项未开始':failed.length?'本轮已结束，可重试失败项':'导入完成';
        el('stage').textContent=done<queue.length?'已停止':failed.length?'部分文件导入失败':'成功处理 '+successes+' 项 · 新增 '+(successes-merged)+' 项 · 合并 '+merged+' 项';
        const pending=[...remaining];
        if (pending.length) {
            el('start').hidden=false;
            el('start').textContent=done<queue.length?'继续导入未完成项':'重试失败项';
            el('start').onclick=()=>run(pending);
        }
    }
    el('pause').onclick=()=>{
        paused=!paused;
        el('stage').textContent=paused?'当前任务完成后暂停':'正在导入';
        el('pause').textContent=paused?'继续':'暂停';
        if (!paused) resume?.();
    };
    el('stop').onclick=()=>{
        stopped=true;
        el('pause').disabled=true;
        el('stop').disabled=true;
        el('status').textContent='正在等待已开始的任务完成…';
        resume?.();
    };
    el('start').onclick=()=>run(matched.filter(r=>r.selected));
    el('filters').oninput=render;
    el('dedup').onchange=render;
    el('all').onchange=()=>select(matched,el('all').checked);
    el('clear').onclick=()=>{
        rows.length=problems.length=skipped=0;
        expanded.clear();
        roots.clear();
        visibleCounts.clear();
        render();
    };
    for (const [button,input] of [['folder','dirs'],['files','loose']]) {
        el(button).onclick=()=>el(input).click();
        el(input).onchange=()=>{
            const files=Array.from(el(input).files);
            el(input).value='';
            if (input==='loose' && !rows.length && files.length===1 && /\.(srt|vtt|txt|pdf|docx)$/i.test(files[0].name)) {
                dialog.close();
                return host.importDocument(files);
            }
            scan(files);
        };
    }
    dialog.ondragover=e=>{e.preventDefault();e.stopPropagation();tree.classList.add('drag')};
    dialog.ondragleave=()=>tree.classList.remove('drag');
    dialog.ondrop=e=>{
        e.preventDefault();e.stopPropagation();tree.classList.remove('drag');
        if (!el('sources').hidden) collect(e.dataTransfer);
    };
    dialog.onkeydown=e=>e.stopPropagation();
    dialog.oncancel=e=>{if(running)e.preventDefault()};
    dialog.onclose=()=>{generation++;batches.length=0;dialog.remove()};
    el('close').onclick=()=>dialog.close();
    el('cancel').onclick=()=>dialog.close();
    document.body.append(dialog);
    dialog.showModal();
    render();
    if (host.transfer) return collect(host.transfer);
}
