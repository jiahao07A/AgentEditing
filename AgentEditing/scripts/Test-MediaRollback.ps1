#Requires -Version 7.2
# Use only a disposable installation. Deny replacement of the second bundle or receipt.
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot
$test=Join-Path $root ".local/rollback-$([guid]::NewGuid().ToString('N'))"
$assets=Join-Path $test '.local/OpenChatCut/resources/dist/assets'
[IO.Directory]::CreateDirectory($assets) | Out-Null
[IO.Directory]::CreateDirectory("$test/scripts") | Out-Null
foreach($file in 'MediaFilter.ps1','NormalizeVideo.ps1','ImportOptions.js','ImportSettings.js','MediaChecks.js','FolderImport.html','FolderImport.js'){
    [IO.File]::Copy("$PSScriptRoot/$file","$test/scripts/$file")
}
[IO.File]::Copy("$root/.local/OpenChatCut/resources/dist/assets/icons-D-Ob29Mo.js","$assets/icons-D-Ob29Mo.js")
$names='Editor-BtOEBOtc','SettingsDialog-cB-dblNv'
$paths=foreach($name in $names){
    [IO.File]::Copy("$root/.local/$name.original.js","$assets/$name.js")
    "$assets/$name.js"
    "$test/.local/$name.applied.sha256"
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
    try { & "$test/scripts/MediaFilter.ps1" -Restore:$Restore }
    catch {
        if (!$_.Exception.Message.Contains("已回滚：写入 $locked 失败")) {throw}
        $failed=$true
    }
    finally { $lock.Dispose() }
    if(!$failed){throw '未触发写入错误'}
    if (Get-ChildItem "$test/.local" -Filter 'import-*.tmp') {throw '临时文件未清理'}
    if(($before -join ',') -ne ((Get-ImportSnapshot) -join ',')){throw '未完整回滚两个发布文件与校验记录'}
}
$baseline=Get-ImportSnapshot
Assert-ImportRollback $paths[2]
[IO.File]::WriteAllText("$test/.local/OpenChatCut/resources/app.asar",'invalid fixture')
try {
    & "$test/scripts/MediaFilter.ps1" -IncludeVideo
    throw '错误接受损坏的 ASAR'
} catch {
    if (!$_.Exception.Message.Contains('已回滚：OpenChatCut 发布包')) {throw}
}
if (($baseline -join ',') -ne ((Get-ImportSnapshot) -join ',')) {throw 'ASAR 失败未回滚前端'}
# With no first receipt yet, failure of the second must leave the first absent.
[IO.File]::WriteAllText($paths[3],(Get-FileHash -LiteralPath $paths[2]).Hash)
Assert-ImportRollback $paths[3]
& "$test/scripts/MediaFilter.ps1"
foreach ($i in 0,2) {
    $sha=(Get-FileHash -LiteralPath $paths[$i]).Hash
    if ($sha -eq $baseline[$i] -or $sha -ne [IO.File]::ReadAllText($paths[$i+1])) {throw '发布包与安装回执不一致'}
}
Assert-ImportRollback $paths[2] -Restore
[IO.File]::Move("$test/scripts/ImportOptions.js","$test/scripts/ImportOptions.unavailable")
& "$test/scripts/MediaFilter.ps1" -Restore
[IO.File]::Move("$test/scripts/ImportOptions.unavailable","$test/scripts/ImportOptions.js")
foreach ($i in 0,2) {
    if ((Get-FileHash -LiteralPath $paths[$i]).Hash -ne $baseline[$i]) {throw '恢复未还原原版'}
}
Assert-ImportRollback $paths[3]
& "$test/scripts/MediaFilter.ps1"
$installed=Get-ImportSnapshot
& "$test/scripts/MediaFilter.ps1"
if(($installed -join ',') -ne ((Get-ImportSnapshot) -join ',')){throw '重复安装结果不一致'}
Write-Output '通过：安装、恢复及校验记录写入失败回滚、重装一致性。'
