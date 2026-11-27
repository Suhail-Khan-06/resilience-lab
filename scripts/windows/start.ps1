# Starts ResilienceLab (production build) on http://localhost:8080 with local limits. Ctrl+C stops it and all child services.
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
if (-not (Test-Path 'server\dist\server.js') -or -not (Test-Path 'web\dist\index.html')) { & "$PSScriptRoot\setup.ps1" }
$env:PORT = '8080'
$env:HOST = '127.0.0.1'
$env:LAB_PROFILE = 'local'
Write-Host 'ResilienceLab: http://localhost:8080'
node server\dist\server.js
