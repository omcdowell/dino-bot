#!/usr/bin/env bash
# Sign and verify the release files with cosign, several at a time, without the TUF cache race (v0.1.26).
#
#   build/release-cosign.sh trust  TRUSTDIR             fetch Sigstore's trust data ONCE (one process)
#   build/release-cosign.sh sign   TRUSTDIR FILE...     cosign sign-blob, JOBS at a time
#   build/release-cosign.sh verify TRUSTDIR FILE...     cosign verify-blob, JOBS at a time (env RE ISS REPO)
#
# Why: every cosign sign-blob / verify-blob refreshes Sigstore's TUF metadata into one cache dir
# (TUF_ROOT, default ~/.sigstore/root) and writes it there. Several at once on a cold cache race on
# those files: release.yml run 49237244232 (v0.1.26) lost 3 of 38 verify-blob calls to
# "tuf refresh failed: failed to persist metadata". So `trust` runs `cosign initialize` once, in its
# own empty cache, and copies the two TUF-verified targets it fetched (trusted_root.json,
# signing_config.v0.2.json) into TRUSTDIR; then every parallel process is given them as files
# (--trusted-root, and --signing-config for signing) and never opens a TUF cache. Each one also gets
# its own empty TUF_ROOT (under TRUSTDIR/tuf/), so even a cosign that ignored the files could not
# share a cache; build/cosign-race-check.sh fails if anything was written there.
#
# Env: COSIGN (default cosign), JOBS (default 4). Exits non-zero if any file fails; that file's log
# is printed. Bundles: <file>.sigstore.json next to each file.
set -euo pipefail
cmd=${1:?trust|sign|verify}; TRUST=${2:?trust dir}; shift 2
COSIGN=${COSIGN:-cosign}; JOBS=${JOBS:-4}
export COSIGN TRUST

case $cmd in
trust)
  mkdir -p "$TRUST"
  tuf=$(mktemp -d "${TMPDIR:-/tmp}/cosign-tuf.XXXXXX")
  TUF_ROOT=$tuf "$COSIGN" initialize >"$tuf.log" 2>&1 || { cat "$tuf.log" >&2; exit 1; }
  for t in trusted_root.json signing_config.v0.2.json; do
    set -- "$tuf"/*/targets/"$t"
    [ $# = 1 ] && [ -s "$1" ] || { echo "release-cosign: cosign initialize left no single $t in $tuf" >&2; exit 1; }
    cp "$1" "$TRUST/$t"
  done
  rm -rf "$tuf" "$tuf.log"
  echo "release-cosign: trust data in $TRUST ($(cd "$TRUST" && ls trusted_root.json signing_config.v0.2.json | tr '\n' ' '))"
  ;;
sign|verify)
  [ -s "$TRUST/trusted_root.json" ] && [ -s "$TRUST/signing_config.v0.2.json" ] || { echo "release-cosign: run '$0 trust $TRUST' first" >&2; exit 1; }
  [ $# -gt 0 ] || { echo "release-cosign: no files" >&2; exit 1; }
  if [ "$cmd" = verify ]; then : "${RE:?}" "${ISS:?}" "${REPO:?}"; export RE ISS REPO; fi
  mkdir -p "$TRUST/tuf"
  export CMD=$cmd
  printf '%s\0' "$@" | xargs -0 -n1 -P"$JOBS" sh -c '
    f=$1; tuf=$(mktemp -d "$TRUST/tuf/$(basename "$f").XXXXXX"); log=$tuf.log
    if [ "$CMD" = sign ]; then
      TUF_ROOT=$tuf "$COSIGN" sign-blob --yes --bundle "$f.sigstore.json" \
        --trusted-root "$TRUST/trusted_root.json" --signing-config "$TRUST/signing_config.v0.2.json" "$f" >"$log" 2>&1
    else
      TUF_ROOT=$tuf "$COSIGN" verify-blob "$f" --bundle "$f.sigstore.json" --trusted-root "$TRUST/trusted_root.json" \
        --certificate-identity-regexp "$RE" --certificate-oidc-issuer "$ISS" \
        --certificate-github-workflow-repository "$REPO" >"$log" 2>&1
    fi || { echo "release-cosign: $CMD failed: $f"; cat "$log"; exit 1; }
    echo "$CMD OK: $f"' sh
  ;;
*) echo "release-cosign: unknown command $cmd" >&2; exit 2 ;;
esac
