#Requires -Version 7.2
param([switch]$Restore,[switch]$VideoOnly)
if ($Restore -and $VideoOnly) { throw '请只指定一种恢复方式。' }
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$archive = Join-Path $root '.local/OpenChatCut/resources/app.asar'
$backup = Join-Path $root '.local/OpenChatCut-0.2.18.original.asar'
$original = '907c63b8e19d6bede5b2709cefed6fa34fe7d571b05e81fc26db29cb7fad161a'
$video = '59150c9948fc250e92bf603fa17e2898fd5a33f3947d5bc0702e4b1327e2251a'
$patched = 'c91e463fd9b2b44503a9d5ef8b11066f244feff87498c7080434b2e6a3317996'
$current = (Get-FileHash -LiteralPath $archive).Hash
$target = if ($Restore) { $original } elseif ($VideoOnly) { $video } else { $patched }
if ($Restore -and $current -eq $target) { return }
if ($current -notin @($original,$video,$patched)) { throw 'OpenChatCut 发布包与 v0.2.18 基线不符，停止修改。' }
if (!(Test-Path -LiteralPath $backup)) {
    if ($current -ne $original) { throw '缺少原版 ASAR 备份，无法保证恢复。' }
    [IO.File]::Copy($archive,$backup)
}
if ((Get-FileHash -LiteralPath $backup).Hash -ne $original) { throw '原版 ASAR 备份校验失败。' }

if ($current -eq $target) { return }

# @electron/asar 读取的 v0.2.18 固定布局。等长替换不改变其他条目的偏移。
function Set-ArchiveFragment([IO.Stream]$Stream, [int]$Offset, [int]$Length, [string]$Before, [string]$After) {
    $Stream.Position = 481389702 + $Offset
    $bytes = [byte[]]::new($Length)
    if ($Stream.Read($bytes,0,$Length) -ne $Length) { throw '读取补丁目标代码失败。' }
    $source = [Text.Encoding]::ASCII.GetString($bytes)
    $result = $source.Replace($Before,$After) -replace "\n +",' '
    if (!$source.Contains($Before) -or $result.Length -gt $Length) { throw '补丁目标代码与预期不符。' }
    $Stream.Position = 481389702 + $Offset
    $Stream.Write([Text.Encoding]::ASCII.GetBytes($result.PadRight($Length)))
}
$temp = "$archive.$([guid]::NewGuid()).tmp"
try {
    [IO.File]::Copy($backup,$temp)
    if (!$Restore) {
        $stream = [IO.File]::Open($temp,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite)
        try {
            # 新版逐次选择解码器。保留硬件编码、软件重试和长 GOP 处理，仅让默认解码使用 CPU。
            Set-ArchiveFragment $stream 1016975 69 'resolveDecodeArgs = (encoder) => resolveHwDecodeArgs(ffmpeg, encoder)' 'resolveDecodeArgs = async () => []'
            if (!$VideoOnly) {
                # 宿主 key-probes 的封装保留 URL 检查，并在每次调用时读取 proxyDispatcher()。
                Set-ArchiveFragment $stream 2978540 210 '=> fetch(' '=> fetchWithProxy17('
                Set-ArchiveFragment $stream 2605912 374 'createGroq({ apiKey: key, baseURL: options.groqBaseUrl })' 'createGroq({apiKey:key,baseURL:options.groqBaseUrl,fetch:fetchWithProxy17})'
            }
            # desktop-dist/app-main.mjs 和首个 4 MiB 块的 SHA-256。第二块不变。
            $main = [byte[]]::new(5629368)
            $stream.Position = 481389702
            if ($stream.Read($main,0,$main.Length) -ne $main.Length) { throw '读取主程序失败。' }
            $sha = [Security.Cryptography.SHA256]::Create()
            try {
                $digest = [Convert]::ToHexString($sha.ComputeHash($main)).ToLowerInvariant()
                $block = [Convert]::ToHexString($sha.ComputeHash($main,0,4194304)).ToLowerInvariant()
            } finally { $sha.Dispose() }
            $stream.Position = 5977686
            $stream.Write([Text.Encoding]::ASCII.GetBytes($digest))
            $stream.Position = 5977783
            $stream.Write([Text.Encoding]::ASCII.GetBytes($block))
        } finally { $stream.Dispose() }
    }
    if ((Get-FileHash -LiteralPath $temp).Hash -ne $target) { throw '服务端补丁校验失败，保留原程序。' }
    [IO.File]::Move($temp,$archive,$true)
} finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp }
}
Write-Output '服务端程序包已更新，需重新启动 OpenChatCut 后台进程。'
