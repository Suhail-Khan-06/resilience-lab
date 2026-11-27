# Development mode: backend with auto-restart (8080) + Vite dev server with hot reload (http://localhost:5173).
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
if (-not (Test-Path 'node_modules')) { npm ci }
npm run dev
