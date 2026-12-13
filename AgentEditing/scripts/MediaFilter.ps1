#Requires -Version 7.2
param([switch]$Restore)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$bundle = Join-Path $root '.local/OpenChatCut/resources/dist/assets/Editor-BtOEBOtc.js'
$backup = Join-Path $root '.local/Editor-BtOEBOtc.original.js'
$originalHash = '0c46b769a8bc235ab1bdf37b5a8cae08f1d19311b2348dd4e23853b5b78ec966'
$current = (Get-FileHash -LiteralPath $bundle).Hash
if ($current -eq $originalHash) {
    if ($Restore) { return }
    if (!(Test-Path -LiteralPath $backup)) { [IO.File]::Copy($bundle, $backup) }
}
if ((Get-FileHash -LiteralPath $backup).Hash -ne $originalHash) {
    throw 'OpenChatCut v0.2.17 原版校验失败，未覆盖文件。'
}

# 对应上游 directoryDrop、useMediaPoolFileImport 和预览区。Pc 是原版 kindOf。
$code = [IO.File]::ReadAllText($backup)
function Update-UniqueFragment([string]$before, [string]$after) {
    $index = $script:code.IndexOf($before, [StringComparison]::Ordinal)
    if ($index -lt 0 -or $index -ne $script:code.LastIndexOf($before, [StringComparison]::Ordinal)) {
        throw "无法唯一定位导入入口 $before"
    }
    $script:code = $script:code.Replace($before, $after)
}
Update-UniqueFragment 't.visitedFiles+=1,t.files.push(e)' 'if(!Pc(e)){t.unsupportedFiles++;return}t.visitedFiles+=1,t.files.push(e)'

# 文件夹已在收集阶段按路径同步过滤。普通多选和拖放共用该回调。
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

# 独立入口及菜单共用同一会话。保留原有单文件、时间线和重新链接流程。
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
        if(files?.length>400){let list=Array.from(files);if(o.current)o.current.value="";return folderImport(parent,{files:list})}
        return f(files,parent)
    },
    pickDirectory:parent=>folderImport(parent),
    handleDrop:(transfer,parent)=>nF(transfer)||transfer.files?.length>400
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
$module = $module.Replace('/* TEMPLATE */ null', (ConvertTo-Json -InputObject $template -Compress)).Replace('/* ICONS */ null', (ConvertTo-Json -InputObject $paths -Compress))
Update-UniqueFragment 'function pF({semanticScopeId:e,assets:t' ("`n" + $module + "`nfunction pF({semanticScopeId:e,assets:t")
$bytes = [Text.Encoding]::UTF8.GetBytes($code)
$patchedHash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes))
$receipt = Join-Path $root '.local/Editor-BtOEBOtc.applied.sha256'
$previous = if (Test-Path $receipt) { [IO.File]::ReadAllText($receipt).Trim() }
$filterOnly = '16D1A5224034BADD7127E695D0C016D1382969749386B18D5352D52C3DDDBB9B'
if ($current -notin @($originalHash,$patchedHash,$filterOnly,$previous)) { throw '编辑器已被其他操作修改，未覆盖文件。' }
if ($Restore) { $bytes = [IO.File]::ReadAllBytes($backup) }
if ($current -ne [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes))) {
    $temp = "$bundle.$([guid]::NewGuid()).tmp"
    [IO.File]::WriteAllBytes($temp,$bytes)
    [IO.File]::Move($temp,$bundle,$true)
    if (!$Restore) { [IO.File]::WriteAllText($receipt,$patchedHash) }
    Write-Output '导入配置已更新，请保存工程后按 Ctrl+F5 刷新编辑器。'
}
