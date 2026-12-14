#Requires -Version 7.2
param([switch]$Restore,[switch]$IncludeVideo)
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
function Get-ImportBundlePlan($name,$originalHash) {
    $bundle = Join-Path $root ".local/OpenChatCut/resources/dist/assets/$name.js"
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
    if ($name -eq 'SettingsDialog-cB-dblNv') {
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
# 两个发布文件均通过校验后再写入。
$plans = @(
    Get-ImportBundlePlan 'Editor-BtOEBOtc' '0c46b769a8bc235ab1bdf37b5a8cae08f1d19311b2348dd4e23853b5b78ec966'
    Get-ImportBundlePlan 'SettingsDialog-cB-dblNv' 'BA1067605141BECEF0F2C5C0BDC9616BDB2AD158370B38903941DE42B2FB6371'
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
if ($plans.Count) { Write-Output '导入配置已更新，请保存工程后按 Ctrl+F5 刷新编辑器。' }
