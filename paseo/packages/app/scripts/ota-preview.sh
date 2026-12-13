#!/usr/bin/env bash
# Put this checkout's JS on a phone in minutes, without a TestFlight build (R18 over-the-air preview).
# Exports the app's JS for iOS, signs it and publishes it into a daemon's OTA folder. The phone gets
# it from its own daemon (src/ota/ota-sync.ts) and runs it at its next cold start.
#
#   scripts/ota-preview.sh --key <private-key.pem> --paseo-home <daemon's paseoHome> \
#     --daemon-url http://<daemon host>:<port> [--runtime-version <rv>] [--keep-dist <dir>]
#
# Run it in a checkout with node_modules, from paseo/packages/app or anywhere (it cds there).
# Environment: the phone's build env, because expo config goes into the signed manifest and
# EXPO_PUBLIC_* values are inlined in the JS. For a TestFlight build, PASEO_FLAVOUR=public (and
# the rest of scripts/ios-testflight/common.zsh's exports); the default is the "own" flavour.
#
# The update reaches only the build whose runtimeVersion matches: by default this checkout's
# flavour plus DINOBOT_IOS_BUILD (ota-config.js). A native change (new module, new build number)
# needs a TestFlight build; JS-only fixes do not. Only builds made with PASEO_OTA_CERT take updates.
#
# Undo: publish an older checkout the same way, or delete <paseoHome>/ota/ios/<rv> (the phone
# then keeps the update it has until a newer one or a reinstall; the embedded JS is the fallback).
#
# The key stays where it is: it is read by ota-publish.mjs and never copied or printed. It must be
# mode 600 and outside the repo.
set -euo pipefail
die() { echo "ota-preview: $*" >&2; exit 2; }
KEY= HOME_DIR= URL= RV= KEEP= PLATFORM=ios
while [ $# -gt 0 ]; do
  case $1 in
    --key) KEY=${2:-}; shift 2 ;;
    --paseo-home) HOME_DIR=${2:-}; shift 2 ;;
    --daemon-url) URL=${2:-}; shift 2 ;;
    --runtime-version) RV=${2:-}; shift 2 ;;
    --keep-dist) KEEP=${2:-}; shift 2 ;;
    -h|--help) sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
done
[ -n "$KEY" ] && [ -n "$HOME_DIR" ] && [ -n "$URL" ] || die "--key, --paseo-home and --daemon-url are required (see --help)"
[ -f "$KEY" ] || die "no key file at $KEY"
APP=$(cd "$(dirname "$0")/.." && pwd)
REPO=$(git -C "$APP" rev-parse --show-toplevel)
KEY=$(cd "$(dirname "$KEY")" && pwd)/$(basename "$KEY")
case $KEY in "$REPO"/*) die "the private key is inside the repo: keep it outside" ;; esac
perm=$(stat -c %a "$KEY" 2>/dev/null || stat -f %Lp "$KEY")
[ "$perm" = 600 ] || [ "$perm" = 400 ] || die "the private key is mode $perm: chmod 600 it"
case $URL in http://*|https://*) ;; *) die "--daemon-url must start with http:// or https://" ;; esac
URL=${URL%/}
[ -d "$HOME_DIR" ] || die "no paseoHome at $HOME_DIR"
cd "$APP"
[ -n "$RV" ] || RV=$(node -e 'const {resolveFlavour}=require("./release-flavour.js"); const {otaRuntimeVersion}=require("./ota-config.js"); console.log(otaRuntimeVersion(resolveFlavour().id))')
SHA=$(git rev-parse --short=10 HEAD); dirty=$(git status --porcelain -- . | head -1)
echo "ota-preview: $SHA${dirty:+ (with uncommitted changes)} -> runtime $RV"
DIST=${KEEP:-$(mktemp -d "${TMPDIR:-/tmp}/ota-preview.XXXXXX")}
[ -n "$KEEP" ] || trap 'rm -rf "$DIST"' EXIT
mkdir -p "$DIST"
t0=$(date +%s)
# the workspace packages the app imports (built output, not sources): skip with OTA_PREVIEW_SKIP_DEPS=1
[ "${OTA_PREVIEW_SKIP_DEPS:-}" = 1 ] || (cd ../.. && npm run build:app-deps) >"$DIST.export.log" 2>&1 || { tail -30 "$DIST.export.log" >&2; die "build:app-deps failed (log: $DIST.export.log)"; }
npx expo export --platform "$PLATFORM" --output-dir "$DIST" >>"$DIST.export.log" 2>&1 || { tail -30 "$DIST.export.log" >&2; die "expo export failed (log: $DIST.export.log)"; }
npx expo config --json --type public >"$DIST/expo-config.json" 2>>"$DIST.export.log" || die "expo config failed (log: $DIST.export.log)"
t1=$(date +%s)
node scripts/ota-publish.mjs --dist "$DIST" --platform "$PLATFORM" --runtime-version "$RV" --key "$KEY" \
  --asset-base-url "$URL/api/ota/assets/$PLATFORM/$RV" --out "$HOME_DIR/ota"
rm -f "$DIST.export.log"
echo "ota-preview: export $((t1 - t0)) s; published to $HOME_DIR/ota/$PLATFORM/$RV in $(( $(date +%s) - t0 )) s. The phone takes it on its next sync and runs it at the next cold start."
