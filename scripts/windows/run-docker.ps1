# Locally distributed deployment with Docker Desktop: each service in its own container. UI at http://localhost:8080
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { Write-Error 'Docker Desktop is required for this mode.'; exit 1 }
if (-not (Test-Path '.env')) {
  $token = -join ((48..57) + (97..122) | Get-Random -Count 40 | ForEach-Object { [char]$_ })
  "LAB_INTERNAL_TOKEN=$token" | Out-File -Encoding ascii .env
  Write-Host 'Created .env with a random admin token (not committed).'
}
docker compose up --build
