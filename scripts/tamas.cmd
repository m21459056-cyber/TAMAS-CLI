@echo off
rem Launch TAMAS from a source checkout on Windows (builds on first run).
setlocal
set "ROOT=%~dp0.."
if not exist "%ROOT%\dist\cli.js" (
  echo Building TAMAS (first run)... 1>&2
  pushd "%ROOT%"
  if not exist node_modules call npm install --no-audit --no-fund
  call npm run build
  popd
)
node "%ROOT%\dist\cli.js" %*
