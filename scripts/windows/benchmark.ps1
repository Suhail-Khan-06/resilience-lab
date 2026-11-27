# Re-runs the official benchmark (6 scenarios x 3 paired trials, ~17 min). Do not use the machine meanwhile.
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
npm run bench -- --scenarios all --repeats 3 --seed 1337 --out ../benchmarks/results
