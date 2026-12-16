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
        throw "OpenChatCut v0.2.18 原版校验失败，未覆盖 $name。"
    }
    $allowed = @($originalHash)
    if (Test-Path $receipt) { $allowed += [IO.File]::ReadAllText($receipt).Trim() }
    if ($Restore) {
        if ($current -notin $allowed) { throw "$name 与安装记录不符，未覆盖文件。" }
        return [pscustomobject]@{Path=$bundle;Receipt=$receipt;Bytes=[IO.File]::ReadAllBytes($backup);Hash=$originalHash}
    }
    $script:code = [IO.File]::ReadAllText($backup)
    if ($name -eq 'edit-CgaT6I0C') {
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
            Update-UniqueFragment 'let a=p(i,new Set(e.deletedWordIdx??[])' 'let a=p(agentWordTimes(i,t),new Set(e.deletedWordIdx??[])'
            $script:code += "`nexport {agentWordTimes,agentNaturalOrder};"
        }
    } elseif ($name -eq 'reduce-A4iXtS7-') {
        if (!$WithoutVoiceFix) {
            # 纯转写按源帧拆分。已经剪过的片段沿用完整编辑列表，以窗口限定两侧。
            Update-UniqueFragment 'function Pe(e,t,n,r){' ($voiceGuard+'function Pe(e,t,n,r){')
            # v0.2.18 的重排音频保留原生分词；视频与纯转写音频按绝对源帧拆分。
            Update-UniqueFragment 's=o&&t.transcriptPlayOrder?.length?Ne(t,e.fps,i):null,c=o?_({...t,playbackRate:1},0,i).endFrame:a.endFrame,l=!s&&g(t)?ve(t,e.fps,c,o?`edited`:`source`):null' 's=o&&!agentSimpleVoice(t)?Ne(t,e.fps,i*(t.playbackRate??1)):null,edited=o&&agentEditedVoice(t),l=!edited&&g(t)?agentSplitWords(t,e.fps,a.endFrame):null'
            Update-UniqueFragment 'd?f+i:o&&l?0:a.endFrame' 'd?f+i:a.endFrame'
            Update-UniqueFragment 'return[j(h),j(v)]}function Fe(' 'if(s){h.agentVoiceBounds=v.agentVoiceBounds=void 0}else if(edited)agentSplitWindow(t,h,v,e.fps);return[j(h),j(v)]}function Fe('
            Update-UniqueFragment '...he(t.words),transcriptStale:!1' '...he(t.words),agentVoiceBounds:void 0,transcriptStale:!1'
            $windowEdit = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'VoiceEdits.js'))
            Update-UniqueFragment 'function ke(e,t,n){' ($windowEdit.Replace("`r`n","`n")+"`nfunction ke(e,t,n){")
            Update-UniqueFragment 'Math.max(1,F(e.transcript,t,n,N(e))-(e.srcInFrame??0))' 'Math.max(1,Math.round((F(e.transcript,t,n,N(e))-(e.srcInFrame??0))/(e.playbackRate??1)))'
            Update-UniqueFragment 'let n=F(t.transcript,new Set(t.deletedWordIdx??[]),e.fps,N(t));r=Math.min' 'let rate=t.playbackRate??1,n=F(t.transcript,new Set(t.deletedWordIdx??[]),e.fps,N(t));if(agentSimpleVoice(t))n=Math.max(n,(t.srcInFrame??0)+t.durationInFrames*rate);r=Math.min'
            Update-UniqueFragment 'i=Math.min(i,Math.max(1,n-r))}let a=x' 'i=Math.min(i,Math.max(1,Math.round((n-r)/rate)))}let a=x'
            # 在宿主统一的时长更新入口传入新窗口，保留片段变长时的避让行为。
            Update-UniqueFragment 'let a=ke({...i,...r},n,e.fps),o=i.startFrame' 'let patch=i.kind===`audio`?agentVoiceWindow(i,n,e.fps,{...i,...r}):{},a=patch.durationInFrames??ke({...i,...r},n,e.fps),o=i.startFrame'
            Update-UniqueFragment '{...e,...r,durationInFrames:a}:l?.has(e.id)' '{...e,...r,...patch,durationInFrames:a}:l?.has(e.id)'
            Update-UniqueFragment 'let r=t.playOrder,i=new Set(n.deletedWordIdx??[]);if(r==null)' 'let r=t.playOrder,i=new Set(n.deletedWordIdx??[]);if(agentSimpleVoice(n)&&agentNaturalOrder(r,n.transcript.length))return e;if(r==null)'
            Update-UniqueFragment 'r.add(e);return X(e,t.id,r,{deletedWordIdx:[...r]})' 'r.add(e);if(r.size===(n.deletedWordIdx?.length??0))return e;return X(e,t.id,r,{deletedWordIdx:[...r]})'
        }
    } elseif ($name -eq 'fcpxml-DOdTcSZw') {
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
            Update-UniqueFragment 'let srcStart = msToFrame(words[wi].start, fps) - leadIn;' 'let srcStart = wi===0&&agentNaturalOrder(opts.playOrder,words.length)?0:msToFrame(words[wi].start, fps) - leadIn;'
            Update-UniqueFragment 'return { startFrame: it.srcInFrame ?? 0, durFrames: it.durationInFrames };' 'return agentSourceWindow(it);'
            Update-UniqueFragment 'return opts.window ? windowSegments(segs, offsetFrames, opts.window) : segs;' 'agentVoiceEdges(segs,words,opts,fps,deleted,offsetFrames);return opts.window ? agentTimelineParts(windowSegments(segs, offsetFrames, opts.window),offsetFrames,opts.window) : segs;'
            Update-UniqueFragment 'trimAfter: segment.srcEndFrame,' 'trimAfter: segment.srcEndFrame, playbackRate: segment.playbackRate ?? item.playbackRate ?? 1,'
            Update-UniqueFragment 'const fromF = seg.fromFrame + (Math.max(wS, seg.srcStartFrame) - seg.srcStartFrame);' 'const fromF = seg.fromFrame + (Math.max(wS, seg.srcStartFrame) - seg.srcStartFrame)/(seg.playbackRate??opts.window?.rate??1);'
            Update-UniqueFragment 'const toF = seg.fromFrame + (Math.min(wE, seg.srcEndFrame) - seg.srcStartFrame);' 'const toF = seg.fromFrame + (Math.min(wE, seg.srcEndFrame) - seg.srcStartFrame)/(seg.playbackRate??opts.window?.rate??1);'
            Update-UniqueFragment 'function retimedWordEntries(words, deleted, fps, offsetFrames, opts = {}) {' 'function retimedWordEntries(words, deleted, fps, offsetFrames, opts = {}) {words=agentWordTimes(words,fps);'
            Update-UniqueFragment 'const seg = findSegment(wS, wE);' 'const seg = findSegment(wS, wE);if(seg&&(wS>=seg.srcEndFrame||wE<=seg.srcStartFrame))continue;'
            Update-UniqueFragment 'const segments = types_hasOperationalTranscript(item) ? audibleTranscriptSegments(' ('if(types_hasOperationalTranscript(item)&&agentVoiceDuration(item)===0)return null;'+$voiceGuard+'const segments = types_hasOperationalTranscript(item) && agentEditedVoice(item) ? audibleTranscriptSegments(')
        }
    } elseif ($name -eq 'TimelineComposition-CC3Eym9b') {
        if (!$WithoutVoiceFix) {
            Update-UniqueFragment 'trimBefore:t.srcStartFrame,trimAfter:t.srcEndFrame,volume:' 'trimBefore:t.srcStartFrame,trimAfter:t.srcEndFrame,playbackRate:t.playbackRate??e.playbackRate??1,volume:'
            Update-UniqueFragment 'let l=g(e)?Ht(k(e.transcript,' ('if(g(e)&&D(e)?.durFrames===0)return null;'+$voiceGuard+'let l=g(e)&&agentEditedVoice(e)?Ht(k(e.transcript,')
        }
        if (!$WithoutPreviewFix) {
            # 仅换源时重新创建视频解码组件，保留播放位置和独立音频组件。
            Update-UniqueFragment '(B,{...n,style:o,objectFit:a})' '(B,{...n,style:o,objectFit:a},n.src)'
            Update-UniqueFragment '(P,{...t,preservePitch:!0})' '(P,{...t,preservePitch:!0,pauseWhenBuffering:!0})'
            Update-UniqueFragment 'headless:!0,onVideoFrame:a}):(0,X.jsx)(G,' 'headless:!0,onVideoFrame:a},e.src):(0,X.jsx)(G,'
            Update-UniqueFragment 'onVideoFrame:D,style:{width:`100%`,height:`100%`},objectFit:t})' 'onVideoFrame:D,style:{width:`100%`,height:`100%`},objectFit:t},e.src)'
        }
    } elseif ($name -eq 'SettingsDialog-C3orSzIy') {
        Update-UniqueFragment 'key:`assets`,title:`素材 · 转写`,icon:`folder`,groups:[' 'key:`assets`,title:`素材 · 转写`,icon:`folder`,groups:[{key:`agent-import`,title:`素材导入`,vendors:[{key:`agent-import/local`,vendor:`localdisk`,icon:`folder`,title:`并发与存储`,fields:[]} ]},'
        Update-UniqueFragment 'function ra({page:e,hint:t,ctx:n}){let r=i();' 'function ra({page:e,hint:t,ctx:n}){let r=i();if(e.key===`agent-import/local`)return(0,L.jsx)(AgentImportSettings,{});'
        Update-UniqueFragment 'function Pn(e,t,n,r,i){return' 'function Pn(e,t,n,r,i){if(t.key===`agent-import`)return true;return'
        Update-UniqueFragment 'function G(e,t,n,r,i){if(t.connection' 'function G(e,t,n,r,i){if(t.key===`agent-import/local`)return true;if(t.connection'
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
    Update-UniqueFragment 'e.current?.seekTo(Bn(n,r,t)??n.startFrame)' '(()=>{const frame=Bn(n,r,t);if(frame!=null||n.kind!=="audio")e.current?.seekTo(frame??n.startFrame)})()'
}
if (!$WithoutPreviewFix) {
    # 长时间线不要把所有生成请求一次塞给浏览器，保留原片和音频加载能力。
    $queue = @'
// Only the longest local WAV on the active timeline. Never persist the blob URL.
function usePreviewVoice(project,timelineId){
    const items=project.timelines.find(t=>t.id===timelineId)?.items;
    const voice=Y.useMemo(()=>items?.reduce((best,item)=>
        item.kind==="audio"&&aF(item.src)&&/\.wav$/i.test(item.src)&&!item.denoisedSrc&&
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
    Update-UniqueFragment 'var hF=new Map;function gF(e)' ($queue.Replace("`r`n","`n")+"`nvar hF=new Map;function gF(e)")
    Update-UniqueFragment 'n.promise=fetch(`/api/preview-proxy?${r}`' 'n.promise=queuePreviewProxy(`/api/preview-proxy?${r}`'
    Update-UniqueFragment 'function AF(e,t){let n=(0,Y.useMemo)(()=>_t(e,t)' 'function AF(e,t){const voice=usePreviewVoice(e,t);let n=(0,Y.useMemo)(()=>_t(e,t)'
    Update-UniqueFragment 'if(e.kind!==`video`||!e.src)return e;let t=wF(e.src,ao())' 'if(voice&&e.kind==="audio"&&e.src===voice.src&&!e.denoisedSrc&&(e.sourceRevision??e.sourceContentHash)===voice.revision){const copy={...e,src:voice.url};if(e.agentVoiceBounds?.src===e.src)copy.agentVoiceBounds={...e.agentVoiceBounds,src:voice.url};return copy}if(e.kind!==`video`||!e.src)return e;let t=wF(e.src,ao())'
    Update-UniqueFragment '[e,a]);return{project:o' '[e,a,voice]);return{project:o'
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
# Replace only the verified v0.2.18 offline-source effect, retaining its public return shape.
$start=$script:code.IndexOf('function GY(e){let[t,n]=(0,Y.useState)(()=>new Set)',[StringComparison]::Ordinal)
if ($start -lt 0) { throw '未找到原版离线素材检查函数。' }
$end=$script:code.IndexOf('function KY(e){',$start,[StringComparison]::Ordinal)
if ($end -le $start -or $end-$start -gt 1500) { throw '离线素材检查边界不匹配。' }
$checks=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'MediaChecks.js')).Replace("`r`n","`n")
Update-UniqueFragment $script:code.Substring($start,$end-$start) ("`n"+$checks+"`n")
Update-UniqueFragment 'f=GY(n),p=qY(i)' 'f=agentOfflineMedia(n,i),p=qY(i)'
# 只在导入窗口使用原始 File 获取真实路径。严格引用时禁止走上传回退。
Update-UniqueFragment 'async function YC(e,t,n,r){let i=await JC(e,t);' 'async function YC(e,t,n,r){let source=agentImportSources.get(e),i=source?.copy?null:await JC(source?.original??e,t);if(!i&&source?.strict)throw Error("无法建立原片引用，未上传副本");'
Update-UniqueFragment 'originalFilePath:rw(e),sourceSize:e.size' 'originalFilePath:rw(agentImportSources.get(e)?.original??e),sourceSize:e.size'
Update-UniqueFragment 'if(hI(t),$c(e)&&++t.mediaFiles>1e4)' 'hI(t);if(!$c(e)){t.unsupportedFiles++;return}if(++t.mediaFiles>1e4)'

# 文件夹已在收集阶段按路径同步过滤。此回调保留单独文档确认和纯附件提示。
$filter = @'
try{
    let files=Array.from(e), media=files.filter($c);
    if(manual && files.length===1 && /\.(srt|vtt|txt|pdf|docx)$/i.test(files[0].name)
       && window.confirm("将所选字幕或脚本作为工程文档导入素材库？"))media=files;
    let notice=files.length>media.length?OI({unsupportedFiles:files.length-media.length},a):null;
    if(!media.length){i(notice);return false}
    let errors=await DI({files:media,targetFolderId:r,targetFolderIds:c,signal:f,onImport:t,onMoveAssets:n,onNormalization:l,onProgress:e=>g(t=>Math.max(t??0,e))});
    if(errors.length)throw errors[0];
    if(notice)i(notice);
    return g(1),true
}
'@
$filter = $filter.Replace("`r",'').Replace("`n",'')

Update-UniqueFragment 'try{let i=await DI({files:Array.from(e),signal:f,targetFolderId:r,targetFolderIds:c,onImport:t,onMoveAssets:n,onNormalization:l,onProgress:e=>g(t=>Math.max(t??0,e))});if(i.length)throw i[0];return g(1),!0}' $filter
Update-UniqueFragment 'async(e,r,c,u)=>{if(!e?.length)return!0;' 'async(e,r,c,u,manual=false)=>{if(!e?.length)return!0;'
Update-UniqueFragment 'v=(0,Y.useCallback)((e,t)=>_(e,t),[_])' 'v=(0,Y.useCallback)((e,t)=>_(e,t,undefined,undefined,true),[_])'
Update-UniqueFragment 'for(let t of Array.from(e))await r(t)' 'for(let t of Array.from(e))if($c(t))await r(t)'

# 本窗口尊重自动转写偏好。引用原片时只用宿主本地提取，避免并行上传衍生音轨。
Update-UniqueFragment 'function CY(e,t){return{onProgress:t,onNormalization:' 'function CY(e,t){return{agentPool:e.lifecycle?.agentPool===true,onProgress:t,onNormalization:'
Update-UniqueFragment 'let f=i===`video`||i===`audio`?Mr(n,i).catch(()=>null):Promise.resolve(null),p=i===`video`||i===`audio`?Promise.any(' 'let needsAudio=(i===`video`||i===`audio`)&&(!t.agentPool||Ar()),f=needsAudio&&!(t.agentPool&&l.desktopImport)?Mr(n,i).catch(()=>null):Promise.resolve(null),p=needsAudio?Promise.any('

# 仅在本窗口显式标记的视频完成导入时略过四帧预热。保留原生封面与按需请求。
Update-UniqueFragment 'r.kind!==`audio`&&Io(r)}}}async function wY(' 'r.kind!==`audio`&&!(r.kind===`video`&&e.lifecycle?.agentDeferFrames===true)&&Io(r)}}}async function wY('

# 独立入口及菜单共用同一会话。保留原有文档确认、时间线和重新链接流程。
Update-UniqueFragment 'onUpload:()=>N.current?.click(),onPickFolder:R?()=>void B(Ee):void 0' 'onUpload:()=>B(Ee),onPickFolder:R?()=>void B(Ee):void 0'
Update-UniqueFragment '"aria-label":t(`上传素材`),"data-tip":t(`上传素材`),disabled:e.busy,onClick:e.onUpload' '"aria-label":"导入文件或文件夹","data-tip":"导入文件或文件夹","aria-haspopup":"dialog",disabled:e.busy,onClick:e.onUpload'
Update-UniqueFragment 'onClick:e.onUpload,children:(0,X.jsx)(q,{name:`upload`,size:19})})' 'onClick:e.onUpload,children:(0,X.jsx)(q,{name:`upload`,size:19})}),(0,X.jsx)(`button`,{type:"button",className:"cc-media-icon cc-tip","data-tip":"导入文件夹","aria-label":"导入文件夹",title:"导入文件夹",disabled:e.busy,onClick:e.onPickFolder,children:(0,X.jsx)(q,{name:"folderPlus",size:19})})'
Update-UniqueFragment 'NI({onImport:s,onMoveAssets:v,onCreateFolder:h,setError:M,t:k})' 'NI({assets:t,onImport:s,onMoveAssets:v,onCreateFolder:h,setError:M,t:k})'
$integration = @'
folderImport=(parent,transfer)=>agentFolderImport({
    parent,transfer,assets:e.assets||[],create:r,move:n,upload:t,busy:m,progress:g,report:i,
    importDocument:files=>v(files,parent)
});
return{inputRef:o,busy:p,setBusy:m,uploadRatio:h,scanProgress:u,normalizationStatus:c,cancelImport:f,canPickDirectory:true,
    pickFiles:(files,parent)=>{
        const list=Array.from(files??[]);
        if(!list.some($c))return v(list,parent);
        if(o.current)o.current.value="";
        return folderImport(parent,{files:list})
    },
    pickDirectory:parent=>folderImport(parent),
    handleDrop:(transfer,parent)=>SI(transfer)||Array.from(transfer.files??[]).some($c)
        ?folderImport(parent,transfer):y.handleDrop(transfer,parent)
}}
'@
Update-UniqueFragment '));return{inputRef:o,busy:p,setBusy:m,uploadRatio:h,scanProgress:u,normalizationStatus:c,cancelImport:f,canPickDirectory:EI(),pickFiles:v,...y}}' (')),'+$integration)
$module = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'FolderImport.js')).Replace("`r`n","`n")
$template = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'FolderImport.html')).Replace("`r`n","`n")
$icons = [IO.File]::ReadAllText((Join-Path (Split-Path $bundle) 'icons-CDGNrSqY.js'))
$paths = [ordered]@{}
foreach ($icon in 'folder','folderPlus','plus','x','trash','search','chevronDown','filePlay','fileHeadphone','image','check','upload') {
    $path = [regex]::Match($icons, '\b'+$icon+':`([^`]+)`').Groups[1].Value
    if (!$path) { throw "缺少原生图标 $icon" }
    $paths[$icon] = $path
}
$module = $shared + "`n" + $module.Replace('/* TEMPLATE */ null', (ConvertTo-Json -InputObject $template -Compress)).Replace('/* ICONS */ null', (ConvertTo-Json -InputObject $paths -Compress))
Update-UniqueFragment 'function PI({semanticScopeId:e,assets:t' ("`n" + $module + "`nfunction PI({semanticScopeId:e,assets:t")
}
# 全部发布文件通过校验后再写入。
$plans = @(
    Get-ImportBundlePlan 'Editor-CAoKkbHi' '1CD7A1293F34E22EFB345662F632A8C162DD93847DD64DA93022C58FEFFB55E0'
    Get-ImportBundlePlan 'SettingsDialog-C3orSzIy' '91E3FC31C8B99451236A0CDA28562E9565E79029AE36566B889993C20F02FC8E'
    Get-ImportBundlePlan 'TimelineComposition-CC3Eym9b' 'E0846E40AF1CB14EB11695C025DCE149A3D3C4E7F6245072F12B20426D97AEFA'
    Get-ImportBundlePlan 'fcpxml-DOdTcSZw' 'E811D6CD3AE58B0A49CDE39B4AB9ABDC0740601360C9698DF25BC60644FBB068'
    Get-ImportBundlePlan 'edit-CgaT6I0C' 'A2F463B7DA208AA2256482C5524B97AE8DFF906F1B690F1479852147D74CF02C'
    Get-ImportBundlePlan 'reduce-A4iXtS7-' 'E034236C7F52C6BEEC82CA7D30960A5D22F0C635FDF2883FA574F0E2A8EB21D1'
    $renderPath=Join-Path $root '.local/OpenChatCut/resources/remotion-bundle/bundle.js'
    $renderHash='08BADA6CF927D9CE2C122F54BBE616A45001E5C0C6C0BA1070DBA34FE28DF6E6'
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
        $cache=Join-Path $profileDir 'remotion-bundle-0.2.18/bundle.js'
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
