#Requires -Version 7.2
# Use only a disposable installation. Deny replacement of the second bundle or receipt.
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot
$test=Join-Path $root ".local/rollback-$([guid]::NewGuid().ToString('N'))"
$assets=Join-Path $test '.local/OpenChatCut/resources/dist/assets'
[IO.Directory]::CreateDirectory($assets) | Out-Null
[IO.Directory]::CreateDirectory("$test/scripts") | Out-Null
foreach($file in 'MediaFilter.ps1','NormalizeVideo.ps1','VoiceTiming.js','VoiceEdits.js','ImportOptions.js','ImportSettings.js','MediaChecks.js','FolderImport.html','FolderImport.js'){
    [IO.File]::Copy("$PSScriptRoot/$file","$test/scripts/$file")
}
[IO.File]::Copy("$root/.local/OpenChatCut/resources/dist/assets/icons-D-Ob29Mo.js","$assets/icons-D-Ob29Mo.js")
$names='Editor-BtOEBOtc','SettingsDialog-cB-dblNv','TimelineComposition-DF4RAuip','fcpxml-C5UOLc4E'
$paths=foreach($name in $names){
    [IO.File]::Copy("$root/.local/$name.original.js","$assets/$name.js")
    "$assets/$name.js"
    "$test/.local/$name.applied.sha256"
}
$desktop=Join-Path $test 'desktop'
$renderDir=Join-Path $test '.local/OpenChatCut/resources/remotion-bundle'
$paths+="$renderDir/bundle.js"
$paths+="$test/.local/RemotionVoice.applied.sha256"
$paths+="$desktop/remotion-bundle-0.2.17/bundle.js"
$paths+="$test/.local/profile/remotion-bundle-0.2.17/bundle.js"
foreach ($index in 8,10,11) {
    [IO.Directory]::CreateDirectory((Split-Path $paths[$index])) | Out-Null
    [IO.File]::Copy("$root/.local/RemotionVoice.original.js",$paths[$index])
}
foreach ($name in 'edit-f68Uu-Tq','reduce-Cy8sRYib') {
    [IO.File]::Copy("$root/.local/$name.original.js","$assets/$name.js")
    $paths+="$assets/$name.js"
    $paths+="$test/.local/$name.applied.sha256"
}
function Get-ImportSnapshot {
    foreach($path in $paths){
        if([IO.File]::Exists($path)){ (Get-FileHash -LiteralPath $path).Hash }else{ 'missing' }
    }
}
function Assert-ImportRollback($locked,[switch]$Restore) {
    $locked=[IO.Path]::GetFullPath($locked)
    $before=Get-ImportSnapshot
    $lock=[IO.File]::Open($locked,'Open','Read','Read')
    $failed=$false
    try { & "$test/scripts/MediaFilter.ps1" -DesktopProfile $desktop -Restore:$Restore }
    catch {
        if (!$_.Exception.Message.Contains("已回滚：写入 $locked 失败")) {throw}
        $failed=$true
    }
    finally { $lock.Dispose() }
    if(!$failed){throw '未触发写入错误'}
    if (Get-ChildItem "$test/.local" -Filter 'import-*.tmp') {throw '临时文件未清理'}
    if(($before -join ',') -ne ((Get-ImportSnapshot) -join ',')){throw '未完整回滚发布文件与校验记录'}
}
$baseline=Get-ImportSnapshot
Assert-ImportRollback $paths[2]
Assert-ImportRollback $paths[4]
Assert-ImportRollback $paths[6]
Assert-ImportRollback $paths[8]
Assert-ImportRollback $paths[11]
Assert-ImportRollback $paths[14]
[IO.File]::WriteAllText("$test/.local/OpenChatCut/resources/app.asar",'invalid fixture')
try {
    & "$test/scripts/MediaFilter.ps1" -DesktopProfile $desktop -IncludeVideo
    throw '错误接受损坏的 ASAR'
} catch {
    if (!$_.Exception.Message.Contains('已回滚：OpenChatCut 发布包')) {throw}
}
if (($baseline -join ',') -ne ((Get-ImportSnapshot) -join ',')) {throw 'ASAR 失败未回滚前端'}
# With no first receipt yet, failure of the second must leave the first absent.
[IO.File]::WriteAllText($paths[3],(Get-FileHash -LiteralPath $paths[2]).Hash)
Assert-ImportRollback $paths[3]
& "$test/scripts/MediaFilter.ps1" -DesktopProfile $desktop
foreach ($i in 0,2,4,6,8,12,14) {
    $sha=(Get-FileHash -LiteralPath $paths[$i]).Hash
    if ($sha -eq $baseline[$i] -or $sha -ne [IO.File]::ReadAllText($paths[$i+1])) {throw '发布包与安装回执不一致'}
}
Assert-ImportRollback $paths[2] -Restore
Assert-ImportRollback $paths[4] -Restore
Assert-ImportRollback $paths[8] -Restore
[IO.File]::Move("$test/scripts/ImportOptions.js","$test/scripts/ImportOptions.unavailable")
& "$test/scripts/MediaFilter.ps1" -DesktopProfile $desktop -Restore
[IO.File]::Move("$test/scripts/ImportOptions.unavailable","$test/scripts/ImportOptions.js")
foreach ($i in 0,2,4,6,8,10,11,12,14) {
    if ((Get-FileHash -LiteralPath $paths[$i]).Hash -ne $baseline[$i]) {throw '恢复未还原原版'}
}
Assert-ImportRollback $paths[3]
& "$test/scripts/MediaFilter.ps1" -DesktopProfile $desktop
$installed=Get-ImportSnapshot
& "$test/scripts/MediaFilter.ps1" -DesktopProfile $desktop -WithoutPreviewFix
$without=Get-ImportSnapshot
if($without[4] -eq $installed[4] -or $without[4] -eq $baseline[4] -or $without[0] -eq $baseline[0] -or $without[6] -ne $installed[6]){throw '预览单独回退失败'}
& "$test/scripts/MediaFilter.ps1" -DesktopProfile $desktop -WithoutVoiceFix
$voiceOff=Get-ImportSnapshot
if($voiceOff[0] -eq $installed[0] -or $voiceOff[4] -eq $baseline[4] -or $voiceOff[4] -eq $installed[4]){throw '单独撤销口播修复影响预览'}
$editor=[IO.File]::ReadAllText($paths[0])
if(!$editor.Contains('function usePreviewVoice(') -or !$editor.Contains('e.current?.seekTo(Nn(n,r,t)??n.startFrame)')){throw '未保留预览或未恢复原版跳转'}
foreach ($i in 6,8,10,11,12,14) {
    if ($voiceOff[$i] -ne $baseline[$i] -or $installed[$i] -eq $baseline[$i]) {throw '渲染或 XML 回退失败'}
}
& "$test/scripts/MediaFilter.ps1" -DesktopProfile $desktop
if(($installed -join ',') -ne ((Get-ImportSnapshot) -join ',')){throw '重复安装结果不一致'}
Write-Output '通过：安装、恢复及校验记录写入失败回滚、重装一致性。'
