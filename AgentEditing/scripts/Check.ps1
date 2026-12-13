#Requires -Version 7.2
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot
$listener=Get-NetTCPConnection -LocalPort 5199 -State Listen -ErrorAction SilentlyContinue
if (!$listener -or (Get-Process -Id $listener[0].OwningProcess).Path -ne (Join-Path $root '.local/OpenChatCut/OpenChatCut.exe')) { throw '无法确认本地 OpenChatCut 进程' }
$token=[Environment]::GetEnvironmentVariable('AGENTEDITING_OPENCHATCUT_TOKEN','User')
if (!$token) {throw '请先运行 Start.ps1'}
$headers=@{Authorization="Bearer $token";Accept='application/json, text/event-stream'}
$url='http://127.0.0.1:5199/api/external-mcp/mcp'
function Invoke-EditorRequest($method,$params,$id) {
    $payload=@{jsonrpc='2.0';method=$method;params=$params}
    if ($id) {$payload.id=$id}
    $result=Invoke-WebRequest -NoProxy -Uri $url -Headers $headers -Method Post -ContentType 'application/json' -Body ($payload|ConvertTo-Json -Depth 10 -Compress) -TimeoutSec 20 -MaximumRedirection 0
    if($result.Headers['Mcp-Session-Id']) {$headers['Mcp-Session-Id']=$result.Headers['Mcp-Session-Id'][0]}
    if(!$id){return}
    $content=[string]$result.Content
    if ($content -match '(?m)^data: *(\{.+\})') {$content=$Matches[1]}
    $reply=$content|ConvertFrom-Json -Depth 80
    if($reply.error){throw $reply.error.message}
    if($reply.result.isError){throw $reply.result.content[0].text}
    return $reply.result
}
$hello=Invoke-EditorRequest 'initialize' @{protocolVersion='2025-11-25';capabilities=@{};clientInfo=@{name='AgentEditingCheck';version='1.0'}} 1
Write-Output "MCP $($hello.serverInfo.name) $($hello.serverInfo.version) $($hello.protocolVersion)"
$headers['MCP-Protocol-Version']=$hello.protocolVersion
Invoke-EditorRequest 'notifications/initialized' @{} $null
$tools=Invoke-EditorRequest 'tools/list' @{} 2
Write-Output "工具数 $($tools.tools.Count)"
foreach($tool in @('openchatcut_status','list_projects')){
    $response=Invoke-EditorRequest 'tools/call' @{name=$tool;arguments=@{}} 3
    Write-Output "$tool OK"
    if($tool -eq 'openchatcut_status'){
        $state=$response.content[0].text|ConvertFrom-Json
        Write-Output "模式 $($state.availableToolTier) | 在线工程数 $($state.connectedProjectIds.Count)"
    }
}
