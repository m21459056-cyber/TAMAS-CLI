#!/usr/bin/env sh
# Launch TAMAS from a source checkout (builds on first run). Usage: scripts/tamas.sh [args...]
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ ! -f "$ROOT/dist/cli.js" ]; then
  echo "Building TAMAS (first run)..." >&2
  (cd "$ROOT" && { [ -d node_modules ] || npm install --no-audit --no-fund; } && npm run build >&2)
fi
exec node "$ROOT/dist/cli.js" "$@"
