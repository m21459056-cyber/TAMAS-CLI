# Launch TAMAS from a source checkout (PowerShell, any OS). Builds on first run.
$root = Resolve-Path (Join-Path $PSScriptRoot '..')
if (-not (Test-Path (Join-Path $root 'dist/cli.js'))) {
  Write-Host 'Building TAMAS (first run)...' -ForegroundColor Yellow
  Push-Location $root
  if (-not (Test-Path node_modules)) { npm install --no-audit --no-fund }
  npm run build
  Pop-Location
}
node (Join-Path $root 'dist/cli.js') @args
exit $LASTEXITCODE
