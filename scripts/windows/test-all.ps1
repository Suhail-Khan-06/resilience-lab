# Runs everything the CI runs: lint, typecheck, unit + integration tests, builds, end-to-end tests.
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
npm ci
npm run lint; if ($LASTEXITCODE) { exit $LASTEXITCODE }
npm run typecheck; if ($LASTEXITCODE) { exit $LASTEXITCODE }
npm test; if ($LASTEXITCODE) { exit $LASTEXITCODE }
npx playwright install chromium
npm run test:e2e
