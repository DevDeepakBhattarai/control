param(
    [double]$DelaySeconds = 0
)

$ErrorActionPreference = 'Stop'
$connectorRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$runtimeDirectory = Join-Path $connectorRoot '.data/runtime'
New-Item -ItemType Directory -Path $runtimeDirectory -Force | Out-Null
$logPath = Join-Path $runtimeDirectory 'last-restart.log'

function Write-Log([string]$Message) {
    Add-Content -LiteralPath $logPath -Value "$(Get-Date -Format o) $Message"
}

if ($DelaySeconds -gt 0) {
    Start-Sleep -Milliseconds ([int]($DelaySeconds * 1000))
}

Set-Content -LiteralPath $logPath -Value "$(Get-Date -Format o) Starting server restart."

$connectorPort = 6000
$connectorHost = 'localhost'
foreach ($line in Get-Content -LiteralPath (Join-Path $connectorRoot '.env')) {
    if ($line -match '^\s*PORT\s*=\s*["'']?(\d+)') { $connectorPort = [int]$Matches[1] }
    if ($line -match '^\s*HOST\s*=\s*["'']?([^\s"''#]+)') { $connectorHost = $Matches[1] }
}

$nodeExecutable = (Get-Command node.exe -ErrorAction Stop).Source
$healthUrl = ("http" + "://${connectorHost}:${connectorPort}/health")

$oldPids = @(Get-NetTCPConnection -State Listen -LocalPort $connectorPort -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
foreach ($pidToStop in $oldPids) {
    try {
        Write-Log "Stopping old server PID $pidToStop."
        Stop-Process -Id $pidToStop -Force -ErrorAction Stop
    } catch {
        Write-Log "Stop-Process $pidToStop warning: $($_.Exception.Message)"
    }
}

$freeDeadline = (Get-Date).AddSeconds(15)
while ((Get-Date) -lt $freeDeadline) {
    $stillListening = Get-NetTCPConnection -State Listen -LocalPort $connectorPort -ErrorAction SilentlyContinue
    if (!$stillListening) { break }
    Start-Sleep -Milliseconds 200
}

# Start fresh node dist/server.js unless watchdog already restarted it
$existingAfterStop = Get-NetTCPConnection -State Listen -LocalPort $connectorPort -ErrorAction SilentlyContinue
if (!$existingAfterStop) {
    $proc = Start-Process -FilePath $nodeExecutable -ArgumentList 'dist/server.js' -WorkingDirectory $connectorRoot -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput (Join-Path $runtimeDirectory 'server.stdout.log') `
        -RedirectStandardError (Join-Path $runtimeDirectory 'server.stderr.log')
    Write-Log "Spawned new server PID $($proc.Id)."
}

$deadline = (Get-Date).AddSeconds(30)
do {
    try {
        $health = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
        if ($health.ok -eq $true -and $health.name -in @('control', 'local-codex')) {
            Write-Log "Server healthy: PID=$($health.pid)"
            exit 0
        }
    } catch { }
    Start-Sleep -Milliseconds 300
} while ((Get-Date) -lt $deadline)

Write-Log "ERROR: Server did not become healthy before timeout."
exit 1
