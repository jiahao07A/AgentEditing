#Requires -Version 7.2
param([switch]$Restore)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$archive = Join-Path $root '.local/OpenChatCut/resources/app.asar'
$backup = Join-Path $root '.local/OpenChatCut-0.2.17.original.asar'
$original = 'c88e94dc26c1f0832618ef6a957b72bd680f545fb9275ea03b7fb67ad4db124a'
$patched = 'd8e39fefc591705c728eb02639c36248b41dd6162a950e65e3101846618a71ec'
$current = (Get-FileHash -LiteralPath $archive).Hash
$target = if ($Restore) { $original } else { $patched }
if ($Restore -and $current -eq $target) { return }
if ($current -notin @($original,$patched)) { throw 'OpenChatCut 发布包与 v0.2.17 基线不符，停止修改。' }
if (!(Test-Path -LiteralPath $backup)) {
    if ($current -ne $original) { throw '缺少原版 ASAR 备份，无法保证恢复。' }
    [IO.File]::Copy($archive,$backup)
}
if ((Get-FileHash -LiteralPath $backup).Hash -ne $original) { throw '原版 ASAR 备份校验失败。' }

if ($current -eq $target) { return }

# @electron/asar 读取的 v0.2.17 固定布局。等长替换不改变其他条目的偏移。
# 仅去掉 encodeNormalized 的输入硬解参数，保留 encodeTranscodedVideo 的硬编及软件回退。
$temp = "$archive.$([guid]::NewGuid()).tmp"
try {
    [IO.File]::Copy($backup,$temp)
    if (!$Restore) {
        $stream = [IO.File]::OpenWrite($temp)
        try {
            $line = '    ...await resolveHwDecodeArgs(ffmpeg, preferred),'
            $stream.Position = 483810310 + 750176
            $stream.Write([Text.Encoding]::ASCII.GetBytes('    // CPU decode for software filters'.PadRight($line.Length)))
            # desktop-dist/app-main.mjs 和首个 4 MiB 块的 SHA-256。第二块不变。
            $stream.Position = 6357467
            $stream.Write([Text.Encoding]::ASCII.GetBytes('033cc1699de4e454d58fa11a3ba95db0b110d3df835cc7201a8fcb39acba29e4'))
            $stream.Position = 6357564
            $stream.Write([Text.Encoding]::ASCII.GetBytes('6851fb997e246211787cfbfc3f358bb42fc5e33f5912bf6d5e1b72533cd67d53'))
        } finally { $stream.Dispose() }
    }
    if ((Get-FileHash -LiteralPath $temp).Hash -ne $target) { throw '转码补丁校验失败，保留原程序。' }
    [IO.File]::Move($temp,$archive,$true)
} finally {
    if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp }
}
Write-Output '转码配置已更新，需重新启动 OpenChatCut 后台进程。'
