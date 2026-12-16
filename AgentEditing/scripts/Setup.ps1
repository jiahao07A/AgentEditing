#Requires -Version 7.2
$ErrorActionPreference='Stop'
Set-Location (Split-Path $PSScriptRoot)
New-Item -Type Directory -Force .local,.local/profile,.agents,projects,media,exports | Out-Null
function Invoke-CheckedRtk {
    rtk @args
    if ($LASTEXITCODE -ne 0) {throw "命令失败 $($args[0])"}
}
$pkg='.local/OpenChatCut-0.2.18-x64.exe'
if (!(Test-Path $pkg)) {
    Invoke-CheckedRtk curl.exe -fLsS --retry 2 -o $pkg https://github.com/0xsline/OpenChatCut/releases/download/v0.2.18/OpenChatCut-0.2.18-x64.exe
}
if ((Get-FileHash $pkg).Hash -ne '16b62dc8fbd2918efec40794d497cabb7e8ec8e39c0617394af115cbaa2e0945') {throw '安装包 SHA-256 不一致，停止安装。'}
$required=@('OpenChatCut.exe','resources/app.asar','resources/dist/assets/Editor-CAoKkbHi.js',
    'resources/dist/assets/SettingsDialog-C3orSzIy.js','resources/dist/assets/icons-CDGNrSqY.js',
    'resources/dist/assets/TimelineComposition-CC3Eym9b.js',
    'resources/dist/assets/fcpxml-DOdTcSZw.js','resources/remotion-bundle/bundle.js',
    'resources/dist/assets/edit-CgaT6I0C.js','resources/dist/assets/reduce-A4iXtS7-.js',
    'resources/app.asar.unpacked/node_modules/ffmpeg-static/ffmpeg.exe')
function Get-MissingHostFiles {
    foreach ($file in $required) {
        if (!(Test-Path -LiteralPath ".local/OpenChatCut/$file" -PathType Leaf)) { $file }
    }
}
if (Get-MissingHostFiles) {
    Invoke-CheckedRtk 7z e $pkg '-o.local' '$PLUGINSDIR\app-64.7z' -aos
    if ((Get-FileHash .local/app-64.7z).Hash -ne '91BDC1AF29469B4F4C55791C1B2A9EAA02BB4E6264E84D7963CFF7F71764A2E3') {
        throw 'app-64.7z 校验失败，停止解压。'
    }
    Invoke-CheckedRtk 7z x .local/app-64.7z '-o.local/OpenChatCut' -aos
    $missing=Get-MissingHostFiles
    if ($missing) { throw "安装不完整：$($missing -join ', ')" }
}
if (!(Test-Path .agents/skills/openchatcut/SKILL.md)) {
    Invoke-CheckedRtk git -C .. archive HEAD -o AgentEditing/.local/skill.tar skills/openchatcut LICENSE
    Invoke-CheckedRtk tar -xf .local/skill.tar -C .agents skills/openchatcut
    Invoke-CheckedRtk tar -xf .local/skill.tar -C .agents/skills/openchatcut LICENSE
}
& "$PSScriptRoot/MediaFilter.ps1" -IncludeVideo
Write-Output '本地环境就绪。'
