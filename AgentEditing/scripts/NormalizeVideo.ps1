#Requires -Version 7.2
param([switch]$Restore,[switch]$VideoOnly)
if ($Restore -and $VideoOnly) { throw '请只指定一种恢复方式。' }
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$archive = Join-Path $root '.local/OpenChatCut/resources/app.asar'
$backup = Join-Path $root '.local/OpenChatCut-0.2.17.original.asar'
$original = 'c88e94dc26c1f0832618ef6a957b72bd680f545fb9275ea03b7fb67ad4db124a'
$video = 'd8e39fefc591705c728eb02639c36248b41dd6162a950e65e3101846618a71ec'
$patched = 'e34c55e1e1d198c74b5674f9fc1f7d046159bad4a972f5c4bb2963aae48d82c5'
$current = (Get-FileHash -LiteralPath $archive).Hash
$target = if ($Restore) { $original } elseif ($VideoOnly) { $video } else { $patched }
if ($Restore -and $current -eq $target) { return }
if ($current -notin @($original,$video,$patched)) { throw 'OpenChatCut 发布包与 v0.2.17 基线不符，停止修改。' }
if (!(Test-Path -LiteralPath $backup)) {
    if ($current -ne $original) { throw '缺少原版 ASAR 备份，无法保证恢复。' }
    [IO.File]::Copy($archive,$backup)
}
if ((Get-FileHash -LiteralPath $backup).Hash -ne $original) { throw '原版 ASAR 备份校验失败。' }

if ($current -eq $target) { return }

# @electron/asar 读取的 v0.2.17 固定布局。等长替换不改变其他条目的偏移。
function Set-GroqRequest([IO.Stream]$Stream, [int]$Offset, [int]$Length, [string]$Before, [string]$After) {
    $Stream.Position = 483810310 + $Offset
    $bytes = [byte[]]::new($Length)
    if ($Stream.Read($bytes,0,$Length) -ne $Length) { throw '读取 Groq 代码失败。' }
    $source = [Text.Encoding]::ASCII.GetString($bytes)
    $result = $source.Replace($Before,$After) -replace "\n +",' '
    if (!$source.Contains($Before) -or $result.Length -gt $Length) { throw 'Groq 代码与预期不符。' }
    $Stream.Position = 483810310 + $Offset
    $Stream.Write([Text.Encoding]::ASCII.GetBytes($result.PadRight($Length)))
}
$temp = "$archive.$([guid]::NewGuid()).tmp"
try {
    [IO.File]::Copy($backup,$temp)
    if (!$Restore) {
        $stream = [IO.File]::Open($temp,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite)
        try {
            $line = '    ...await resolveHwDecodeArgs(ffmpeg, preferred),'
            $stream.Position = 483810310 + 750176
            $stream.Write([Text.Encoding]::ASCII.GetBytes('    // CPU decode for software filters'.PadRight($line.Length)))
            if (!$VideoOnly) {
                # 宿主 key-probes 的封装保留 URL 检查，并在每次调用时读取 proxyDispatcher()。
                Set-GroqRequest $stream 2705978 210 '=> fetch(' '=> fetchWithProxy15('
                Set-GroqRequest $stream 2384701 371 'createGroq({ apiKey: key, baseURL: options.groqBaseUrl })' 'createGroq({apiKey:key,baseURL:options.groqBaseUrl,fetch:fetchWithProxy15})'
            }
            # desktop-dist/app-main.mjs 和首个 4 MiB 块的 SHA-256。第二块不变。
            $main = [byte[]]::new(5313734)
            $stream.Position = 483810310
            if ($stream.Read($main,0,$main.Length) -ne $main.Length) { throw '读取主程序失败。' }
            $sha = [Security.Cryptography.SHA256]::Create()
            try {
                $digest = [Convert]::ToHexString($sha.ComputeHash($main)).ToLowerInvariant()
                $block = [Convert]::ToHexString($sha.ComputeHash($main,0,4194304)).ToLowerInvariant()
            } finally { $sha.Dispose() }
            $stream.Position = 6357467
            $stream.Write([Text.Encoding]::ASCII.GetBytes($digest))
            $stream.Position = 6357564
            $stream.Write([Text.Encoding]::ASCII.GetBytes($block))
        } finally { $stream.Dispose() }
    }
    if ((Get-FileHash -LiteralPath $temp).Hash -ne $target) { throw '服务端补丁校验失败，保留原程序。' }
    [IO.File]::Move($temp,$archive,$true)
} finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp }
}
Write-Output '服务端程序包已更新，需重新启动 OpenChatCut 后台进程。'
