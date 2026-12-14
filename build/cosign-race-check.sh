#!/usr/bin/env bash
# Check release.yml's parallel cosign loop off CI, with a cold cache each time (the v0.1.26 race).
#
#   build/cosign-race-check.sh [--runs N] [--jobs P] [--legacy] DIR
#
# DIR: a published release's files and their .sigstore.json bundles, e.g.
#   gh release download v0.1.25 -R omcdowell/dino-bot -D DIR
# Each run starts from nothing (new empty trust/TUF dirs; ~/.sigstore is never used) and verifies
# the same files release.yml's "verify exactly as install.sh / dinobot update will" step does, P at
# a time:
#   default   build/release-cosign.sh trust + verify (what release.yml runs); also fails if any
#             parallel cosign wrote to its TUF dir (it must read only the trust files);
#   --legacy  the v0.1.26 loop: xargs -P cosign verify-blob, all sharing one cold TUF_ROOT.
# Prints failures per run, then the total and each distinct error. Exit 1 if any call failed.
# Env: COSIGN (default cosign; the pinned one is lib/signing.json cosign), KEEP=1 keeps the work dir.
set -euo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd)
RUNS=20 JOBS=4 LEGACY=0
while [ $# -gt 1 ]; do
  case $1 in --runs) RUNS=$2; shift 2 ;; --jobs) JOBS=$2; shift 2 ;; --legacy) LEGACY=1; shift ;; *) break ;; esac
done
DIR=$(cd "${1:?usage: cosign-race-check.sh [--runs N] [--jobs P] [--legacy] DIR}" && pwd)
COSIGN=${COSIGN:-cosign}; command -v "$COSIGN" >/dev/null || { echo "no cosign ($COSIGN)" >&2; exit 2; }
COSIGN=$(command -v "$COSIGN"); export COSIGN JOBS
want=$(jq -r .cosign.version "$HERE/lib/signing.json")
got=$("$COSIGN" version 2>&1 | sed -n 's/^GitVersion: *//p')
[ "$got" = "$want" ] || echo "warning: cosign is $got, lib/signing.json pins $want" >&2
RE=$(cd "$HERE" && node -e 'import("./lib/signature.mjs").then(m => console.log(m.identityRegexp()))')
ISS=$(jq -r .issuer "$HERE/lib/signing.json"); REPO=$(jq -r .repo "$HERE/lib/signing.json")
export RE ISS REPO

cd "$DIR"
# The same list as release.yml's sign and verify steps (the desktop files carry the product name).
NAME=$(jq -r .name "$HERE/lib/product.json")
files=(dinobot-*.tar.gz dinobot-*.tar.zst cosign-*.gz cosign-*.zst install.sh "$NAME"-*.AppImage "$NAME"-*.dmg SHA256SUMS)
for f in "${files[@]}"; do [ -s "$f" ] && [ -s "$f.sigstore.json" ] || { echo "missing $f or its bundle in $DIR" >&2; exit 2; }; done
WORK=$(mktemp -d "${TMPDIR:-/tmp}/cosign-race.XXXXXX")
[ "${KEEP:-}" = 1 ] || trap 'rm -rf "$WORK"' EXIT
mode=$([ $LEGACY = 1 ] && echo "legacy (shared TUF cache)" || echo "release-cosign.sh")
echo "cosign $got, $mode, ${#files[@]} files, $RUNS cold runs at -P$JOBS"

bad_runs=0 bad_calls=0 wrote=0
for i in $(seq 1 "$RUNS"); do
  r=$WORK/run$i; mkdir -p "$r"
  if [ $LEGACY = 1 ]; then
    mkdir -p "$r/tuf"
    printf '%s\0' "${files[@]}" | TUF_ROOT=$r/tuf xargs -0 -n1 -P"$JOBS" sh -c '"$COSIGN" verify-blob "$1" --bundle "$1.sigstore.json" \
      --certificate-identity-regexp "$RE" --certificate-oidc-issuer "$ISS" \
      --certificate-github-workflow-repository "$REPO"' sh >"$r/out" 2>&1 || true
    n=$(grep -c '^Error:' "$r/out" || true)
  else
    if ! "$HERE/build/release-cosign.sh" trust "$r/trust" >"$r/out" 2>&1; then
      n=1; echo "Error: trust step failed" >>"$r/out"
    else
      "$HERE/build/release-cosign.sh" verify "$r/trust" "${files[@]}" >>"$r/out" 2>&1 || true
      n=$(grep -c '^release-cosign: verify failed' "$r/out" || true)
      ok=$(grep -c '^verify OK' "$r/out" || true)
      [ "$((ok + n))" = "${#files[@]}" ] || { echo "run $i: $ok OK + $n failed != ${#files[@]} files" >&2; n=$((n + 1)); }
      w=$(find "$r/trust/tuf" -mindepth 2 -type f 2>/dev/null | wc -l)
      [ "$w" = 0 ] || { echo "run $i: parallel cosign wrote $w files into its TUF dir"; wrote=$((wrote + w)); }
    fi
  fi
  echo "run $i: $n failed"
  [ "$n" = 0 ] || { bad_runs=$((bad_runs + 1)); bad_calls=$((bad_calls + n)); }
done
echo "== $mode -P$JOBS: $bad_runs of $RUNS runs failed, $bad_calls failed calls of $((RUNS * ${#files[@]})); TUF writes by parallel cosign: $wrote"
if [ "$bad_calls" != 0 ]; then
  echo "distinct errors:"
  cat "$WORK"/run*/out | grep -E '^Error:' | sed -E 's/[0-9a-f]{64}/<sha>/g' | sort | uniq -c | sort -rn
fi
[ "$bad_calls" = 0 ] && [ "$wrote" = 0 ]
