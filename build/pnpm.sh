#!/usr/bin/env bash
# pnpm at the version this repo pins ("packageManager" in paseo/package.json), on any machine:
# the `pnpm` on PATH when it is that version, else that exact version run through npm (npm comes
# with Node; GitHub runners and the Mac need no setup step).
#   build/pnpm.sh <pnpm args...>     e.g. build/pnpm.sh install --frozen-lockfile
# Installs use pnpm (one content store, hard-linked into every checkout); `npm run` and `npm pack`
# still work on the installed tree.
set -euo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd)
PIN=$(node -p 'const m=require(process.argv[1]).packageManager||""; m.startsWith("pnpm@")?m.slice(5):""' "$HERE/paseo/package.json")
[ -n "$PIN" ] || { echo "build/pnpm.sh: no pnpm@<version> packageManager in paseo/package.json" >&2; exit 2; }
if command -v pnpm >/dev/null 2>&1 && [ "$(pnpm --version 2>/dev/null)" = "$PIN" ]; then
  exec pnpm "$@"
fi
exec npm exec --yes --no-audit --no-fund --package="pnpm@$PIN" -- pnpm "$@"
