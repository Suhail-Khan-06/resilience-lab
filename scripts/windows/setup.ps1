# One-time setup on Windows: checks Node, installs dependencies, builds the app.
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Write-Error 'Node.js 20.11 or newer is required. Install the LTS version from https://nodejs.org and re-run.'; exit 1 }
$v = [version](node -p "process.versions.node")
if ($v -lt [version]'20.11') { Write-Error "Node $v is too old; need >= 20.11"; exit 1 }
Write-Host "Node $v OK"
npm ci
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
npm run build
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Host "`nSetup complete. Start the app with scripts\windows\start.ps1 (or start.cmd)."
