# @raycast.schemaVersion 1
# @raycast.title Start Control
# @raycast.mode compact
# @raycast.platform windows
# @raycast.description Start Control tray, MCP server, browser support, and Cloudflare tunnel.

param(
    [switch]$InstallShortcut
)

$ErrorActionPreference = 'Stop'
$connectorRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$nodeExecutable = (Get-Command node.exe -ErrorAction Stop).Source
$cloudflaredExecutable = (Get-Command cloudflared.exe -ErrorAction Stop).Source
$watchdogPath = Join-Path $PSScriptRoot 'connector-watchdog.ps1'
foreach ($requiredPath in @($watchdogPath, (Join-Path $connectorRoot '.env'), (Join-Path $connectorRoot 'dist/server.js'), (Join-Path $connectorRoot 'assets/local-codex.ico'))) {
    if (!(Test-Path -LiteralPath $requiredPath -PathType Leaf)) { throw "Required file missing: $requiredPath. Run pnpm install and pnpm build first." }
}

if ($InstallShortcut) {
    $shortcutPath = Join-Path ([Environment]::GetFolderPath('Programs')) 'Control.lnk'
    $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($shortcutPath)
    $shortcut.TargetPath = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
    $shortcut.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSCommandPath`""
    $shortcut.WorkingDirectory = $connectorRoot
    $shortcut.WindowStyle = 7
    $shortcut.IconLocation = (Join-Path $connectorRoot 'assets/local-codex.ico') + ',0'
    $shortcut.Description = 'Start the tray, MCP server, browser support, and Cloudflare tunnel.'
    $shortcut.Save()
    Write-Output "Installed Start Menu launcher: $shortcutPath"
}

$runtimeDirectory = Join-Path $connectorRoot '.data/runtime'
New-Item -ItemType Directory -Path $runtimeDirectory -Force | Out-Null
foreach ($marker in @('paused', 'tunnel-disabled')) {
    $markerPath = Join-Path $runtimeDirectory $marker
    if (Test-Path -LiteralPath $markerPath) { Remove-Item -LiteralPath $markerPath -Force }
}

$arguments = @(
    '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
    '-File', "`"$watchdogPath`"", '-ConnectorDirectory', "`"$connectorRoot`"",
    '-NodeExecutable', "`"$nodeExecutable`"", '-CloudflaredExecutable', "`"$cloudflaredExecutable`""
)
Start-Process -FilePath powershell.exe -ArgumentList $arguments -WorkingDirectory $connectorRoot -WindowStyle Hidden | Out-Null

$connectorPort = 6000
$connectorHost = 'localhost'
foreach ($line in Get-Content -LiteralPath (Join-Path $connectorRoot '.env')) {
    if ($line -match '^\s*PORT\s*=\s*["'']?(\d+)') { $connectorPort = [int]$Matches[1] }
    if ($line -match '^\s*HOST\s*=\s*["'']?([^\s"''#]+)') { $connectorHost = $Matches[1] }
}
$hash = [System.Security.Cryptography.SHA256]::Create()
try { $installationId = [BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($connectorRoot.ToLowerInvariant()))).Replace('-', '') }
finally { $hash.Dispose() }
$deadline = (Get-Date).AddSeconds(45)
do {
    try {
        $health = Invoke-RestMethod -Uri "http://${connectorHost}:${connectorPort}/health" -TimeoutSec 2
        if ($health.ok -eq $true -and $health.name -in @('control', 'local-codex') -and $health.installationId -eq $installationId) {
            Write-Output 'MCP server is healthy. Tray services may still be starting. Check the tray and runtime logs for browser or tunnel errors.'
            exit 0
        }
    } catch { }
    Start-Sleep -Milliseconds 500
} while ((Get-Date) -lt $deadline)
throw "The MCP server did not become healthy. Check the tray and logs in $runtimeDirectory."
