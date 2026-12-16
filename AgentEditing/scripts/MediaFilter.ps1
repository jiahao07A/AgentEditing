#Requires -Version 7.2
param([switch]$Restore,[switch]$IncludeVideo,[switch]$WithoutPreviewFix,[switch]$WithoutVoiceFix,
    [string]$DesktopProfile=(Join-Path $env:APPDATA 'openchatcut'))
if ($Restore -and $IncludeVideo) {throw '恢复前端时请勿同时指定安装转码补丁。'}
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
function Update-UniqueFragment([string]$before, [string]$after) {
    $index = $script:code.IndexOf($before, [StringComparison]::Ordinal)
    if ($index -lt 0 -or $index -ne $script:code.LastIndexOf($before, [StringComparison]::Ordinal)) {
        throw "无法唯一定位导入入口 $before"
    }
    $script:code = $script:code.Replace($before, $after)
}
if (!$Restore) { $shared = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'ImportOptions.js')).Replace("`r`n","`n") }
# 转写仅用于定位。只有明确的文字剪辑操作可以改变音频采样区间。
if (!$Restore -and !$WithoutVoiceFix) {
    $timing = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'VoiceTiming.js')).Replace("`r`n","`n") + "`n"
}
$voiceGuard = 'function agentEditedVoice(v){const order=v.transcriptPlayOrder,b=v.agentVoiceBounds;return !!((b?.split&&b.src===v.src)||v.deletedWordIdx?.length||v.silenceFrames!=null||Object.keys(v.gapCapsMs??{}).length||(order?.length&&(order.length!==v.transcript.length||order.some((idx,i)=>idx!==i))))}'
function Get-ImportBundlePlan($name,$originalHash,$bundle=(Join-Path $root ".local/OpenChatCut/resources/dist/assets/$name.js")) {
    $backup = Join-Path $root ".local/$name.original.js"
    $receipt = Join-Path $root ".local/$name.applied.sha256"
    $current = (Get-FileHash -LiteralPath $bundle).Hash
    if ($current -eq $originalHash) {
        if ($Restore) { return }
        if (!(Test-Path $backup)) { [IO.File]::Copy($bundle,$backup) }
    }
    if ((Get-FileHash -LiteralPath $backup).Hash -ne $originalHash) {
        throw "OpenChatCut v0.2.17 原版校验失败，未覆盖 $name。"
    }
    $allowed = @($originalHash)
    if (Test-Path $receipt) { $allowed += [IO.File]::ReadAllText($receipt).Trim() }
    if ($name -eq 'Editor-BtOEBOtc') {
        $allowed += '16D1A5224034BADD7127E695D0C016D1382969749386B18D5352D52C3DDDBB9B'
    }
    if ($Restore) {
        if ($current -notin $allowed) { throw "$name 与安装记录不符，未覆盖文件。" }
        return [pscustomobject]@{Path=$bundle;Receipt=$receipt;Bytes=[IO.File]::ReadAllBytes($backup);Hash=$originalHash}
    }
    $script:code = [IO.File]::ReadAllText($backup)
    if ($name -eq 'edit-f68Uu-Tq') {
        if (!$WithoutVoiceFix) {
            Update-UniqueFragment 'function s(t,n,r,i,a={}){' ($timing+'function s(t,n,r,i,a={}){t=agentWordTimes(t,r);')
            Update-UniqueFragment 'let n=s[f],i=e(t[n].start,r)' 'let n=s[f],i=n===0&&agentNaturalOrder(a.playOrder,t.length)?0:e(t[n].start,r)'
            Update-UniqueFragment 'return{startFrame:e.srcInFrame??0,durFrames:e.durationInFrames}' 'return agentSourceWindow(e)'
            Update-UniqueFragment 'return a.window?c(u,i,a.window):u' 'agentVoiceEdges(u,t,a,r,n,i);return a.window?agentTimelineParts(c(u,i,a.window),i,a.window):u'
            Update-UniqueFragment 'let c=r(s(t,n,i,a,o)),l=[]' 'let rate=o.window?.rate??1,c=r(s(t,n,i,a,o)),l=[]'
            Update-UniqueFragment 's.fromFrame+(Math.max(a,s.srcStartFrame)-s.srcStartFrame)' 's.fromFrame+(Math.max(a,s.srcStartFrame)-s.srcStartFrame)/(s.playbackRate??rate)'
            Update-UniqueFragment 's.fromFrame+(Math.min(o,s.srcEndFrame)-s.srcStartFrame)' 's.fromFrame+(Math.min(o,s.srcEndFrame)-s.srcStartFrame)/(s.playbackRate??rate)'
            Update-UniqueFragment 'function d(t,n,i,a,o={}){' 'function d(t,n,i,a,o={}){t=agentWordTimes(t,i);'
            # 只接触窗口边缘的词不占用该段的任何一帧。
            Update-UniqueFragment 's=c(a,o);if(!s)continue' 's=c(a,o);if(!s||a>=s.srcEndFrame||o<=s.srcStartFrame)continue'
            # 点击转写词与字幕共用源区间和变速换算，避免命中切点另一侧的词。
            Update-UniqueFragment 'let d=new Set(r.deletedWordIdx??[]),f=s(r.transcript??[],d,c,0,{...a(r),window:i(r)}),p=f.find(e=>l>=e.srcStartFrame&&l<e.srcEndFrame)??f.find(e=>l<=e.srcEndFrame&&u>=e.srcStartFrame);return p?r.startFrame+p.fromFrame+(Math.max(l,p.srcStartFrame)-p.srcStartFrame):null' 'let words=r.transcript??[],idx=o.gi??words.indexOf(o),entry=d(words,new Set(r.deletedWordIdx),c,0,{...a(r),window:i(r)}).find(p=>p.index===idx);return entry?r.startFrame+Math.min(r.durationInFrames-1,Math.round(entry.word.start*c/1000)):null'
            Update-UniqueFragment 'let i=p(r,new Set(e.deletedWordIdx??[])' 'let i=p(agentWordTimes(r,t),new Set(e.deletedWordIdx??[])'
            $script:code += "`nexport {agentWordTimes,agentNaturalOrder};"
        }
    } elseif ($name -eq 'reduce-Cy8sRYib') {
        if (!$WithoutVoiceFix) {
            # 纯转写按源帧拆分。已经剪过的片段沿用完整编辑列表，以窗口限定两侧。
            Update-UniqueFragment 'function Oe(e,t,n,r){' ($voiceGuard+'function Oe(e,t,n,r){')
            Update-UniqueFragment 's=o?_({...t,playbackRate:1},0,i).endFrame:a.endFrame,c=h(t)?ve(t,e.fps,s):null' 'edited=o&&agentEditedVoice(t),s=a.endFrame,c=h(t)&&!edited?agentSplitWords(t,e.fps,s):null'
            Update-UniqueFragment 'srcInFrame:o&&c?0:a.endFrame' 'srcInFrame:s'
            Update-UniqueFragment 'return[D(u),D(d)]}function ke(' 'if(edited)agentSplitWindow(t,u,d,e.fps);return[D(u),D(d)]}function ke('
            Update-UniqueFragment '...k(t.words),transcriptStale:!1' '...k(t.words),agentVoiceBounds:void 0,transcriptStale:!1'
            # 复用宿主分段，把当前播放窗口映射回原片，再投影到新删词结果。
            $windowEdit = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'VoiceEdits.js'))
            Update-UniqueFragment 'function B(e,t,n){' ($windowEdit.Replace("`r`n","`n")+"`nfunction B(e,t,n){")
            Update-UniqueFragment 'Math.max(1,j(e.transcript,t,n,A(e))-r)' 'Math.max(1,Math.round((j(e.transcript,t,n,A(e))-r)/(e.kind===`audio`?e.playbackRate??1:1)))'
            Update-UniqueFragment 'let n=j(t.transcript,new Set(t.deletedWordIdx??[]),e.fps,A(t));r=Math.min' 'let rate=t.playbackRate??1,n=j(t.transcript,new Set(t.deletedWordIdx??[]),e.fps,A(t));if(agentSimpleVoice(t))n=Math.max(n,(t.srcInFrame??0)+t.durationInFrames*rate);r=Math.min'
            Update-UniqueFragment 'i=Math.min(i,Math.max(1,n-r))}let a=y' 'i=Math.min(i,Math.max(1,Math.round((n-r)/rate)))}let a=y'
            Update-UniqueFragment 'return{...i,durationInFrames:B(i,r,e.fps)}})}:e;case`setGapCap`' 'return{...i,...agentVoiceWindow(n,r,e.fps,i)}})}:e;case`setGapCap`'
            Update-UniqueFragment 'return{...i,durationInFrames:B(i,r,e.fps)}})}}case`setTranscriptPlayOrder`' 'return{...i,...agentVoiceWindow(n,r,e.fps,i)}})}}case`setTranscriptPlayOrder`'
            Update-UniqueFragment 'n.id===t.id?{...r,durationInFrames:B(r,i,e.fps)}:n' 'n.id===t.id?{...r,...agentVoiceWindow(n,i,e.fps,r)}:n'
            Update-UniqueFragment 'n.id===t.id?{...o,durationInFrames:B(o,s,e.fps)}:n' 'n.id===t.id?{...o,...agentVoiceWindow(n,s,e.fps,o)}:n'
            Update-UniqueFragment 'let r=t.playOrder;if(r==null)' 'let r=t.playOrder;if(agentSimpleVoice(n)&&agentNaturalOrder(r,n.transcript.length))return e;if(r==null)'
            Update-UniqueFragment 'return r.has(t.idx)?r.delete(t.idx):r.add(t.idx),{...n,deletedWordIdx:[...r],durationInFrames:B(n,r,e.fps)}' 'return r.has(t.idx)?r.delete(t.idx):r.add(t.idx),{...n,deletedWordIdx:[...r],...agentVoiceWindow(n,r,e.fps)}'
            Update-UniqueFragment 'for(let e of t.idxs)e>=0&&e<n.transcript.length&&r.add(e);return{...n,deletedWordIdx:' 'for(let e of t.idxs)e>=0&&e<n.transcript.length&&r.add(e);if(r.size===(n.deletedWordIdx?.length??0))return n;return{...n,deletedWordIdx:'
            Update-UniqueFragment 'deletedWordIdx:[...r],durationInFrames:B(n,r,e.fps)' 'deletedWordIdx:[...r],...agentVoiceWindow(n,r,e.fps)'
            Update-UniqueFragment 'durationInFrames:B(n,new Set,e.fps)' '...agentVoiceWindow(n,new Set,e.fps,{...n,silenceFrames:void 0,gapCapsMs:void 0,transcriptPlayOrder:void 0})'
        }
    } elseif ($name -eq 'fcpxml-C5UOLc4E') {
        if (!$WithoutVoiceFix) {
            Update-UniqueFragment 'function L(e,t){return e.kind!==`audio`||!a(e)?null:' ($voiceGuard+'function L(e,t){return e.kind!==`audio`||!a(e)||!agentEditedVoice(e)?null:')
            Update-UniqueFragment 'function L(e,t){' 'function agentEmptyVoice(e){return u(e)?.durFrames===0}function L(e,t){'
            # 直接传递分段终点，避免把循环小数倍率再取整一次。
            Update-UniqueFragment 'function ee(e,t,n,r,i){let a=x(r)' 'function ee(e,t,n,r,i,end){let a=x(r)'
            Update-UniqueFragment 'endValue:O(e,S(o,C(c,a)),i)' 'endValue:O(e,end==null?S(o,C(c,a)):x(end),i)'
            Update-UniqueFragment 'e.durationInFrames,Math.max(.01,r),t);return{start:a.start' 'e.durationInFrames,Math.max(.01,r),t,e.agentSourceEnd);return{start:a.start'
            Update-UniqueFragment 'f=L(e,t);if(f?.length)' 'f=L(e,t);if(f&&!f.length&&agentEmptyVoice(e))return ``;if(f?.length&&(e.playbackRate??1)!==1)return f.map(p=>ne({...e,transcript:void 0,startFrame:p.fromFrame,durationInFrames:p.durFrames,srcInFrame:p.srcStartFrame,playbackRate:p.playbackRate??e.playbackRate,agentSourceEnd:p.srcEndFrame},t,n,r,null,a)).join("\n");if(f?.length)'
        }
    } elseif ($name -eq 'RemotionVoice') {
        if (!$WithoutVoiceFix) {
            Update-UniqueFragment 'function keptSegments(words, deleted, fps, offsetFrames, opts = {}) {' ($timing+'function keptSegments(words, deleted, fps, offsetFrames, opts = {}) {words=agentWordTimes(words,fps);')
            Update-UniqueFragment 'let srcStart = msToFrame(words[wi].start, fps);' 'let srcStart = wi===0&&agentNaturalOrder(opts.playOrder,words.length)?0:msToFrame(words[wi].start, fps);'
            Update-UniqueFragment 'return { startFrame: it.srcInFrame ?? 0, durFrames: it.durationInFrames };' 'return agentSourceWindow(it);'
            Update-UniqueFragment 'return opts.window ? windowSegments(segs, offsetFrames, opts.window) : segs;' 'agentVoiceEdges(segs,words,opts,fps,deleted,offsetFrames);return opts.window ? agentTimelineParts(windowSegments(segs, offsetFrames, opts.window),offsetFrames,opts.window) : segs;'
            Update-UniqueFragment 'trimAfter: segment.srcEndFrame,' 'trimAfter: segment.srcEndFrame, playbackRate: segment.playbackRate ?? item.playbackRate ?? 1,'
            Update-UniqueFragment 'const fromF = seg.fromFrame + (Math.max(wS, seg.srcStartFrame) - seg.srcStartFrame);' 'const fromF = seg.fromFrame + (Math.max(wS, seg.srcStartFrame) - seg.srcStartFrame)/(seg.playbackRate??opts.window?.rate??1);'
            Update-UniqueFragment 'const toF = seg.fromFrame + (Math.min(wE, seg.srcEndFrame) - seg.srcStartFrame);' 'const toF = seg.fromFrame + (Math.min(wE, seg.srcEndFrame) - seg.srcStartFrame)/(seg.playbackRate??opts.window?.rate??1);'
            Update-UniqueFragment 'function retimedWordEntries(words, deleted, fps, offsetFrames, opts = {}) {' 'function retimedWordEntries(words, deleted, fps, offsetFrames, opts = {}) {words=agentWordTimes(words,fps);'
            Update-UniqueFragment 'const seg = findSegment(wS, wE);' 'const seg = findSegment(wS, wE);if(seg&&(wS>=seg.srcEndFrame||wE<=seg.srcStartFrame))continue;'
            Update-UniqueFragment 'const segments = types_hasOperationalTranscript(item) ? audibleTranscriptSegments(' ('if(types_hasOperationalTranscript(item)&&agentVoiceDuration(item)===0)return null;'+$voiceGuard+'const segments = types_hasOperationalTranscript(item) && agentEditedVoice(item) ? audibleTranscriptSegments(')
        }
    } elseif ($name -eq 'TimelineComposition-DF4RAuip') {
        if (!$WithoutVoiceFix) {
            Update-UniqueFragment 'trimBefore:t.srcStartFrame,trimAfter:t.srcEndFrame,volume:' 'trimBefore:t.srcStartFrame,trimAfter:t.srcEndFrame,playbackRate:t.playbackRate??e.playbackRate??1,volume:'
            Update-UniqueFragment 'let l=g(e)?Xt(O(e.transcript,' ('if(g(e)&&E(e)?.durFrames===0)return null;'+$voiceGuard+'let l=g(e)&&agentEditedVoice(e)?Xt(O(e.transcript,')
        }
        if (!$WithoutPreviewFix) {
            # 仅换源时重新创建视频解码组件，保留播放位置和独立音频组件。
            Update-UniqueFragment '(R,{...n,style:o,objectFit:a})' '(R,{...n,style:o,objectFit:a},n.src)'
            Update-UniqueFragment '(j,{...t,preservePitch:!0})' '(j,{...t,preservePitch:!0,pauseWhenBuffering:!0})'
            Update-UniqueFragment 'headless:!0,onVideoFrame:a}):(0,X.jsx)(A,' 'headless:!0,onVideoFrame:a},e.src):(0,X.jsx)(A,'
            Update-UniqueFragment 'onVideoFrame:D,style:{width:`100%`,height:`100%`},objectFit:t})' 'onVideoFrame:D,style:{width:`100%`,height:`100%`},objectFit:t},e.src)'
        }
    } elseif ($name -eq 'SettingsDialog-cB-dblNv') {
        Update-UniqueFragment 'key:`assets`,title:`素材 · 转写`,icon:`folder`,groups:[' 'key:`assets`,title:`素材 · 转写`,icon:`folder`,groups:[{key:`agent-import`,title:`素材导入`,vendors:[{key:`agent-import/local`,vendor:`localdisk`,icon:`folder`,title:`并发与存储`,fields:[]} ]},'
        Update-UniqueFragment 'function qi({page:e,hint:t,ctx:n}){let r=i();' 'function qi({page:e,hint:t,ctx:n}){let r=i();if(e.key===`agent-import/local`)return(0,j.jsx)(AgentImportSettings,{});'
        Update-UniqueFragment 'function kn(e,t,n,r,i){return' 'function kn(e,t,n,r,i){if(t.key===`agent-import`)return true;return'
        Update-UniqueFragment 'function W(e,t,n,r,i){if(t.connection' 'function W(e,t,n,r,i){if(t.key===`agent-import/local`)return true;if(t.connection'
        $script:code += "`n" + $shared + "`n" + [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'ImportSettings.js')).Replace("`r`n","`n")
    } else {
        Update-EditorImport
    }
    $bytes = [Text.Encoding]::UTF8.GetBytes($script:code)
    $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes))
    $allowed += $hash
    if ($current -notin $allowed) { throw "$name 已被其他操作修改，未覆盖文件。" }
    if ($current -ne $hash -or !(Test-Path $receipt) -or [IO.File]::ReadAllText($receipt).Trim() -ne $hash) {
        [pscustomobject]@{Path=$bundle;Receipt=$receipt;Bytes=$bytes;Hash=$hash}
    }
}

function Update-EditorImport {
if (!$WithoutVoiceFix) {
    Update-UniqueFragment 'e.current?.seekTo(Nn(n,r,t)??n.startFrame)' '(()=>{const frame=Nn(n,r,t);if(frame!=null||n.kind!=="audio")e.current?.seekTo(frame??n.startFrame)})()'
}
if (!$WithoutPreviewFix) {
    # 长时间线不要把所有生成请求一次塞给浏览器，保留原片和音频加载能力。
    $queue = @'
// Only the longest local WAV on the active timeline. Never persist the blob URL.
function usePreviewVoice(project,timelineId){
    const items=project.timelines.find(t=>t.id===timelineId)?.items;
    const voice=Y.useMemo(()=>items?.reduce((best,item)=>
        item.kind==="audio"&&GN(item.src)&&/\.wav$/i.test(item.src)&&!item.denoisedSrc&&
        (!best||item.durationInFrames>best.durationInFrames)?item:best,null),[items]);
    const src=voice?.src;
    const revision=voice?.sourceRevision??voice?.sourceContentHash;
    const [cached,save]=Y.useState(null);
    Y.useEffect(()=>{
        save(null);
        if(!src)return;
        const controller=new AbortController();
        let url;
        fetch(src,{signal:controller.signal,priority:"high"}).then(async response=>{
            const size=Number(response.headers.get("content-length"));
            if(response.status!==200||!(size>0&&size<=128*1024*1024)||!response.headers.get("content-type")?.startsWith("audio/")){
                controller.abort();
                return;
            }
            const blob=await response.blob();
            if(controller.signal.aborted||blob.size!==size)return;
            url=URL.createObjectURL(blob);
            save({src,revision,url});
        }).catch(()=>{}); // 原始流仍由宿主负责播放和缺失提示。
        return ()=>{
            controller.abort();
            if(url)URL.revokeObjectURL(url);
        };
    },[project.id,timelineId,src,revision]);
    return cached&&cached.src===src&&cached.revision===revision?cached:null;
}
const previewLanes=[Promise.resolve(),Promise.resolve()];
let nextPreviewLane=0;
function queuePreviewProxy(url,options){
    const lane=nextPreviewLane++ % previewLanes.length;
    const task=previewLanes[lane].then(()=>{
        options.signal.throwIfAborted();
        return fetch(url,options);
    });
    previewLanes[lane]=task.catch(()=>{});
    return task;
}
'@
    Update-UniqueFragment 'var tP=new Map;function nP(e)' ($queue.Replace("`r`n","`n")+"`nvar tP=new Map;function nP(e)")
    Update-UniqueFragment 'n.promise=fetch(`/api/preview-proxy?${r}`' 'n.promise=queuePreviewProxy(`/api/preview-proxy?${r}`'
    Update-UniqueFragment 'function gP(e,t){let n=(0,Y.useMemo)(()=>et(e,t)' 'function gP(e,t){const voice=usePreviewVoice(e,t);let n=(0,Y.useMemo)(()=>et(e,t)'
    Update-UniqueFragment 'if(e.kind!==`video`||!e.src)return e;let t=uP(e.src,Ua())' 'if(voice&&e.kind==="audio"&&e.src===voice.src&&!e.denoisedSrc&&(e.sourceRevision??e.sourceContentHash)===voice.revision){const copy={...e,src:voice.url};if(e.agentVoiceBounds?.src===e.src)copy.agentVoiceBounds={...e.agentVoiceBounds,src:voice.url};return copy}if(e.kind!==`video`||!e.src)return e;let t=uP(e.src,Ua())'
    Update-UniqueFragment '[e,pP(i)]);return{project:a' '[e,pP(i),voice]);return{project:a'
    # Remotion 给播放地址加上 #t=起点,终点。保留查询参数（其中包含原片路径）。
    $oldPreview = 'let t=e.target.currentSrc||e.target.src,n=k.proxies.find(({src:e,proxy:n})=>[e,n.status===`ready`?n.previewSrc:``].filter(Boolean).some(e=>new URL(e,window.location.href).href===t));n&&k.requestFallback(n.src)'
    $newPreview = @'
let t=e.target.currentSrc||e.target.src;
if(!t)return;
const mediaUrl=value=>new URL(value,window.location.href).href.split("#",1)[0];
const failed=mediaUrl(t);
const hit=k.proxies.find(({proxy})=>proxy.status==="ready"&&proxy.previewSrc&&mediaUrl(proxy.previewSrc)===failed);
if(hit){
    // 在视频元素的原生报错处理器抛出异常前，由宿主通知预览层重新选源。
    e.stopPropagation();
    k.requestFallback(hit.src);
    return;
}
// 保留原片失败时宿主请求兼容副本的逻辑，不拦截原片错误。
const source=k.proxies.find(({src})=>src&&mediaUrl(src)===failed);
if(source)k.requestFallback(source.src);
'@
    Update-UniqueFragment $oldPreview ($newPreview.Replace("`r`n","`n"))
}
# Replace only the verified v0.2.17 offline-source effect, retaining its public return shape.
$start=$script:code.IndexOf('function yJ(e){let[t,n]=(0,Y.useState)(()=>new Set)',[StringComparison]::Ordinal)
if ($start -lt 0) { throw '未找到原版离线素材检查函数。' }
$end=$script:code.IndexOf('function bJ(e){',$start,[StringComparison]::Ordinal)
if ($end -le $start -or $end-$start -gt 1500) { throw '离线素材检查边界不匹配。' }
$checks=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'MediaChecks.js')).Replace("`r`n","`n")
Update-UniqueFragment $script:code.Substring($start,$end-$start) ("`n"+$checks+"`n")
Update-UniqueFragment 'f=yJ(n),p=xJ(i)' 'f=yJ(n,i),p=xJ(i)'
# 只在导入窗口使用原始 File 获取真实路径。严格引用时禁止走上传回退。
Update-UniqueFragment 'async function yC(e,t,n,r){let i=await vC(e,t);' 'async function yC(e,t,n,r){let source=agentImportSources.get(e),i=source?.copy?null:await vC(source?.original??e,t);if(!i&&source?.strict)throw Error("无法建立原片引用，未上传副本");'
Update-UniqueFragment 'originalFilePath:EC(e),sourceSize:e.size' 'originalFilePath:EC(agentImportSources.get(e)?.original??e),sourceSize:e.size'
Update-UniqueFragment 't.visitedFiles+=1,t.files.push(e)' 'if(!Pc(e)){t.unsupportedFiles++;return}t.visitedFiles+=1,t.files.push(e)'

# 文件夹已在收集阶段按路径同步过滤。此回调保留单独文档确认和纯附件提示。
$filter = @'
try{
    let files=Array.from(e), media=files.filter(Pc);
    if(manual && files.length===1 && /\.(srt|vtt|txt|pdf|docx)$/i.test(files[0].name)
       && window.confirm("将所选字幕或脚本作为工程文档导入素材库？"))media=files;
    let notice=files.length>media.length?cF({unsupportedFiles:files.length-media.length},eTranslate):null;
    if(!media.length){i(notice);return false}
    let errors=await sF({files:media,targetFolderId:r,targetFolderIds:a,onImport:t,onMoveAssets:n,onProgress:e=>u(t=>Math.max(t??0,e))});
    if(errors.length)throw errors[0];
    if(notice)i(notice);
    return u(1),true
}
'@
$filter = $filter.Replace("`r",'').Replace("`n",'')
Update-UniqueFragment 'setError:i,t:a}=e,o=(0,Y.useRef)(null),[s,c]' 'setError:i,t:a}=e,eTranslate=a,o=(0,Y.useRef)(null),[s,c]'
Update-UniqueFragment 'try{let i=await sF({files:Array.from(e),targetFolderId:r,targetFolderIds:a,onImport:t,onMoveAssets:n,onProgress:e=>u(t=>Math.max(t??0,e))});if(i.length)throw i[0];return u(1),!0}' $filter
Update-UniqueFragment 'async(e,r,a)=>{if(!e?.length)return!0;c(!0)' 'async(e,r,a,manual=false)=>{if(!e?.length)return!0;c(!0)'
Update-UniqueFragment '},[t,n,i]),f=(0,Y.useCallback)((e,t)=>d(e,t),[d])' '},[t,n,i,eTranslate]),f=(0,Y.useCallback)((e,t)=>d(e,t,undefined,true),[d])'
Update-UniqueFragment 'for(let t of Array.from(e))await r(t)' 'for(let t of Array.from(e))if(Pc(t))await r(t)'

# 本窗口尊重自动转写偏好。引用原片时只用宿主本地提取，避免并行上传衍生音轨。
Update-UniqueFragment 'function Xq(e,t){return{onProgress:t,...Nq(' 'function Xq(e,t){return{agentPool:e.lifecycle?.agentPool===true,onProgress:t,...Nq('
Update-UniqueFragment 'let f=i===`video`||i===`audio`?xr(n,i).catch(()=>null):Promise.resolve(null),p=i===`video`||i===`audio`?Promise.any(' 'let needsAudio=(i===`video`||i===`audio`)&&(!t.agentPool||br()),f=needsAudio&&!(t.agentPool&&l.desktopImport)?xr(n,i).catch(()=>null):Promise.resolve(null),p=needsAudio?Promise.any('

# 仅在本窗口显式标记的视频完成导入时略过四帧预热。保留原生封面与按需请求。
Update-UniqueFragment 'r.kind!==`audio`&&xo(r)}}}async function Zq(' 'r.kind!==`audio`&&!(r.kind===`video`&&e.lifecycle?.agentDeferFrames===true)&&xo(r)}}}async function Zq('

# 独立入口及菜单共用同一会话。保留原有文档确认、时间线和重新链接流程。
Update-UniqueFragment 'onUpload:()=>M.current?.click(),onPickFolder:F?()=>void I(Se):void 0' 'onUpload:()=>I(Se),onPickFolder:F?()=>void I(Se):void 0'
Update-UniqueFragment '"aria-label":t(`上传素材`),"data-tip":t(`上传素材`),disabled:e.busy,onClick:e.onUpload' '"aria-label":"导入文件或文件夹","data-tip":"导入文件或文件夹","aria-haspopup":"dialog",disabled:e.busy,onClick:e.onUpload'
Update-UniqueFragment 'onClick:e.onUpload,children:(0,X.jsx)(q,{name:`upload`,size:19})})' 'onClick:e.onUpload,children:(0,X.jsx)(q,{name:`upload`,size:19})}),(0,X.jsx)(`button`,{type:"button",className:"cc-media-icon cc-tip","data-tip":"导入文件夹","aria-label":"导入文件夹",title:"导入文件夹",disabled:e.busy,onClick:e.onPickFolder,children:(0,X.jsx)(q,{name:"folderPlus",size:19})})'
Update-UniqueFragment 'fF({onImport:s,onMoveAssets:v,onCreateFolder:h,setError:j,t:k})' 'fF({assets:t,onImport:s,onMoveAssets:v,onCreateFolder:h,setError:j,t:k})'
$integration = @'
folderImport=(parent,transfer)=>agentFolderImport({
    parent,transfer,assets:e.assets||[],create:r,move:n,upload:t,busy:c,progress:u,report:i,
    importDocument:files=>f(files,parent)
});
return{inputRef:o,busy:s,setBusy:c,uploadRatio:l,canPickDirectory:true,
    pickFiles:(files,parent)=>{
        const list=Array.from(files??[]);
        if(!list.some(Pc))return f(list,parent);
        if(o.current)o.current.value="";
        return folderImport(parent,{files:list})
    },
    pickDirectory:parent=>folderImport(parent),
    handleDrop:(transfer,parent)=>nF(transfer)||Array.from(transfer.files??[]).some(Pc)
        ?folderImport(parent,transfer):d(transfer.files,parent)
}}
'@
Update-UniqueFragment 'p=dF(d,r,i,a);return{inputRef:o,busy:s,setBusy:c,uploadRatio:l,canPickDirectory:oF(),pickFiles:f,...p}}' $integration
$module = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'FolderImport.js')).Replace("`r`n","`n")
$template = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'FolderImport.html')).Replace("`r`n","`n")
$icons = [IO.File]::ReadAllText((Join-Path (Split-Path $bundle) 'icons-D-Ob29Mo.js'))
$paths = [ordered]@{}
foreach ($icon in 'folder','folderPlus','plus','x','trash','search','chevronDown','filePlay','fileHeadphone','image','check','upload') {
    $path = [regex]::Match($icons, '\b'+$icon+':`([^`]+)`').Groups[1].Value
    if (!$path) { throw "缺少原生图标 $icon" }
    $paths[$icon] = $path
}
$module = $shared + "`n" + $module.Replace('/* TEMPLATE */ null', (ConvertTo-Json -InputObject $template -Compress)).Replace('/* ICONS */ null', (ConvertTo-Json -InputObject $paths -Compress))
Update-UniqueFragment 'function pF({semanticScopeId:e,assets:t' ("`n" + $module + "`nfunction pF({semanticScopeId:e,assets:t")
}
# 全部发布文件通过校验后再写入。
$plans = @(
    Get-ImportBundlePlan 'Editor-BtOEBOtc' '0c46b769a8bc235ab1bdf37b5a8cae08f1d19311b2348dd4e23853b5b78ec966'
    Get-ImportBundlePlan 'SettingsDialog-cB-dblNv' 'BA1067605141BECEF0F2C5C0BDC9616BDB2AD158370B38903941DE42B2FB6371'
    Get-ImportBundlePlan 'TimelineComposition-DF4RAuip' 'A4AC2113877DC8810F653108164E4FECB7697DC93CE1EE190BAEAE6414A0A38B'
    Get-ImportBundlePlan 'fcpxml-C5UOLc4E' '914A033952919276648EA4145B8368BD34A9BCC7A9FBB948E098A3096FA8A3B8'
    Get-ImportBundlePlan 'edit-f68Uu-Tq' '68C7E2DA687161670458ECD0DF556C0C9663501467637D2D5C50E9BE1AEB4435'
    Get-ImportBundlePlan 'reduce-Cy8sRYib' '6588FC4FD0859E5D75C12729276BACB90478535D014ED673015F13B3403E34F4'
    $renderPath=Join-Path $root '.local/OpenChatCut/resources/remotion-bundle/bundle.js'
    $renderHash='A3FB4E3CFCE37ED6196645468AC498D8E691497C3F726C1DFFBE9D97D8026E16'
    $render=Get-ImportBundlePlan 'RemotionVoice' $renderHash $renderPath
    if ($render) { $render }
)
# 宿主只在首次运行时复制渲染包。已有缓存只同步已知版本的单个文件。
$cacheWrites=@(
    $desired=if ($render) { $render.Hash } else { (Get-FileHash -LiteralPath $renderPath).Hash }
    $receipt=Join-Path $root '.local/RemotionVoice.applied.sha256'
    $known=@($renderHash,$desired)
    if (Test-Path -LiteralPath $receipt) { $known += [IO.File]::ReadAllText($receipt).Trim() }
    foreach ($profileDir in @($DesktopProfile,(Join-Path $root '.local/profile')) | Select-Object -Unique) {
        $cache=Join-Path $profileDir 'remotion-bundle-0.2.17/bundle.js'
        if (![IO.File]::Exists($cache)) { continue }
        $hash=(Get-FileHash -LiteralPath $cache).Hash
        if ($hash -eq $desired) { continue }
        if ($hash -notin $known) { throw "渲染缓存版本未知，未覆盖 $cache" }
        $bytes=if ($render) { ,$render.Bytes } else { ,([IO.File]::ReadAllBytes($renderPath)) }
        [pscustomobject]@{Path=$cache;Bytes=$bytes}
    }
)
# Keep the exact pre-install bytes, including receipts from an earlier local build.
function Set-ImportFile([string]$path,[byte[]]$bytes) {
    $temp=Join-Path $root ".local/import-$([guid]::NewGuid()).tmp"
    try {
        [IO.File]::WriteAllBytes($temp,$bytes)
        [IO.File]::Move($temp,$path,$true)
    } catch {
        throw "写入 $path 失败：$($_.Exception.Message)"
    } finally {
        if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp }
    }
}
$writes=@(
    $cacheWrites
    foreach ($plan in $plans) {
        [pscustomobject]@{Path=$plan.Path;Bytes=$plan.Bytes}
    }
    if (!$Restore) {
        foreach ($plan in $plans) {
            [pscustomobject]@{Path=$plan.Receipt;Bytes=[Text.Encoding]::UTF8.GetBytes($plan.Hash)}
        }
    }
)
$undo=[Collections.Generic.Stack[object]]::new()
try {
    foreach ($write in $writes) {
        $old=$null
        if ([IO.File]::Exists($write.Path)) { $old=[IO.File]::ReadAllBytes($write.Path) }
        Set-ImportFile $write.Path $write.Bytes
        $undo.Push([pscustomobject]@{Path=$write.Path;Bytes=$old})
    }
    # NormalizeVideo validates the entire archive before its final atomic replacement.
    if ($IncludeVideo) { & "$PSScriptRoot/NormalizeVideo.ps1" }
} catch {
    $reason=$_.Exception.Message
    $problems=@()
    while ($undo.Count) {
        $entry=$undo.Pop()
        try {
            if ($null -eq $entry.Bytes) {
                # A first-time receipt had no predecessor. Preserve it outside the active path.
                [IO.File]::Move($entry.Path,"$($entry.Path).$([guid]::NewGuid()).rollback")
            } else {
                Set-ImportFile $entry.Path $entry.Bytes
            }
        } catch {
            $problems+="$($entry.Path) $($_.Exception.Message)"
        }
    }
    if ($problems.Count) { throw "导入补丁写入失败：$reason。回滚不完整：$($problems -join '；')" }
    throw "安装或恢复失败，已回滚：$reason"
}
if ($writes.Count) { Write-Output '本机补丁已更新，请保存工程后重开编辑器。' }
