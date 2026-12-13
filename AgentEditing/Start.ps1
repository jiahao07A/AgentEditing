#Requires -Version 7.2
param([switch]$Codex)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$exe = Join-Path $PSScriptRoot '.local/OpenChatCut/OpenChatCut.exe'
$profilePath = Join-Path $PSScriptRoot '.local/profile'
if (!(Test-Path -LiteralPath $exe)) {throw '本地 OpenChatCut 不存在，请参阅 README。'}
$key = 'AGENTEDITING_OPENCHATCUT_TOKEN'
$token = [Environment]::GetEnvironmentVariable($key,'User')
if (!$token) {
    $token = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
    [Environment]::SetEnvironmentVariable($key,$token,'User')
}
$env:AGENTEDITING_OPENCHATCUT_TOKEN = $token
$listener = Get-NetTCPConnection -LocalPort 5199 -State Listen -ErrorAction SilentlyContinue
if (!$listener) {
    $env:OPENCHATCUT_DATA_DIR = Join-Path $PSScriptRoot 'projects'
    $env:OPENCHATCUT_MCP_TOKEN = $token
    try {
        $process = Start-Process -FilePath $exe -WorkingDirectory $PSScriptRoot -ArgumentList ('--user-data-dir="' + $profilePath + '"') -WindowStyle Hidden -PassThru
        for ($i=0;$i -lt 45;$i++) {
            Start-Sleep -Milliseconds 700
            $listener = Get-NetTCPConnection -LocalPort 5199 -State Listen -ErrorAction SilentlyContinue
            if ($listener -or $process.HasExited) {break}
        }
    } finally {
        $env:OPENCHATCUT_MCP_TOKEN = $null
        $env:OPENCHATCUT_DATA_DIR = $null
    }
}
if (!$listener -or (Get-Process -Id $listener[0].OwningProcess).Path -ne $exe) {throw '5199 未就绪或正由其他应用占用，未发送凭据。'}
rtk pwsh.exe -NoProfile -File ./scripts/Check.ps1
if ($LASTEXITCODE -ne 0) {throw 'MCP 检查失败'}
Write-Output '打开编辑器 http://127.0.0.1:5199/ ，进入工程后即可使用完整工具。'
if ($Codex) {rtk codex -c 'mcp_servers.openchatcut.url="http://127.0.0.1:5199/api/external-mcp/mcp"' -c 'mcp_servers.openchatcut.bearer_token_env_var="AGENTEDITING_OPENCHATCUT_TOKEN"'}
