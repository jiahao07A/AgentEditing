#Requires -Version 7.2
$ErrorActionPreference='Stop'
Set-Location (Split-Path $PSScriptRoot)
New-Item -Type Directory -Force .local,.local/profile,.agents,projects,media,exports | Out-Null
function Invoke-CheckedRtk {
    rtk @args
    if ($LASTEXITCODE -ne 0) {throw "命令失败 $($args[0])"}
}
$pkg='.local/OpenChatCut-0.2.17-x64.exe'
if (!(Test-Path $pkg)) {
    Invoke-CheckedRtk curl.exe -fLsS --retry 2 -o $pkg https://github.com/0xsline/OpenChatCut/releases/download/v0.2.17/OpenChatCut-0.2.17-x64.exe
}
if ((Get-FileHash $pkg).Hash -ne '6e6a2d76f2d9bfceb1782ddb1dbef62d955cb55321af18525a389fa16abf9906') {throw '安装包 SHA-256 不一致，停止安装。'}
$required=@('OpenChatCut.exe','resources/app.asar','resources/dist/assets/Editor-BtOEBOtc.js',
    'resources/dist/assets/SettingsDialog-cB-dblNv.js','resources/dist/assets/icons-D-Ob29Mo.js',
    'resources/dist/assets/TimelineComposition-DF4RAuip.js',
    'resources/dist/assets/fcpxml-C5UOLc4E.js','resources/remotion-bundle/bundle.js',
    'resources/dist/assets/edit-f68Uu-Tq.js','resources/dist/assets/reduce-Cy8sRYib.js',
    'resources/app.asar.unpacked/node_modules/ffmpeg-static/ffmpeg.exe')
function Get-MissingHostFiles {
    foreach ($file in $required) {
        if (!(Test-Path -LiteralPath ".local/OpenChatCut/$file" -PathType Leaf)) { $file }
    }
}
if (Get-MissingHostFiles) {
    Invoke-CheckedRtk 7z e $pkg '-o.local' '$PLUGINSDIR\app-64.7z' -aos
    if ((Get-FileHash .local/app-64.7z).Hash -ne 'B0E364FCBE628F0FF66BE74302AA822BE1D9FEA5B8D429250F8A3D567442F27A') {
        throw 'app-64.7z 校验失败，停止解压。'
    }
    Invoke-CheckedRtk 7z x .local/app-64.7z '-o.local/OpenChatCut' -aos
    $missing=Get-MissingHostFiles
    if ($missing) { throw "安装不完整：$($missing -join ', ')" }
}
if (!(Test-Path .agents/skills/openchatcut/SKILL.md)) {
    if (!(Test-Path .local/skill.tar)) {
        Invoke-CheckedRtk git clone --depth 1 -b v0.2.17 https://github.com/0xsline/OpenChatCut.git .local/source
        if ((rtk git -C .local/source rev-parse HEAD) -ne '72ddb3300cda4ed31cbd0bccbfc94fb29b8cffca') {throw '上游版本不符'}
        Invoke-CheckedRtk git -C .local/source archive HEAD -o ../skill.tar skills/openchatcut LICENSE
    }
    Invoke-CheckedRtk tar -xf .local/skill.tar -C .agents skills/openchatcut
    Invoke-CheckedRtk tar -xf .local/skill.tar -C .agents/skills/openchatcut LICENSE
}
& "$PSScriptRoot/MediaFilter.ps1" -IncludeVideo
Write-Output '本地环境就绪。'
