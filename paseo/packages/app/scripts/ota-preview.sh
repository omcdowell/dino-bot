#!/usr/bin/env bash
# Put this checkout's JS on a phone in minutes, without a TestFlight build (R18 over-the-air preview).
# Exports the app's JS for iOS, signs it and publishes it into a daemon's OTA folder. The phone gets
# it from its own daemon (src/ota/ota-sync.ts) and runs it at its next cold start.
#
#   scripts/ota-preview.sh --key <private-key.pem> --paseo-home <daemon's paseoHome> \
#     --daemon-url http://<daemon host>:<port> [--runtime-version <rv>] [--keep-dist <dir>] \
#     [--app-dir <another checkout's packages/app>] [--rollback]
#   scripts/ota-preview.sh --unmerged <branch> | --end-preview | --preview-status   (same options)
#
# --unmerged: let the owner of the daemon try a branch that is not merged yet. Bundles the commit the
# daemon's DinoBot runs plus that branch merged on top, named in the app, for 48 hours at most.
# --end-preview serves the last normal update again. ota-unmerged.mjs says what is refused and why.
#
# --app-dir: export the JS of that checkout (e.g. a clean worktree of origin/next) with this
# checkout's publisher and build records. --rollback: no export; phones go back to the JS built
# into the app (ota-publish.mjs --rollback-to-embedded explains how).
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
# Refuses (ota-publish.mjs): a commit whose native side differs from the build's (ota-builds.json),
# uncommitted native changes, and for public-* runtimes any commit not on $OTA_PUBLISH_BASE
# (default origin/next): unmerged branches reach a TestFlight phone only as a named preview.
#
# Undo: --rollback (phones go back to the embedded JS at their next cold start after a check).
# Deleting <paseoHome>/ota/ios/<rv> only stops new downloads: phones keep the update they have.
#
# The key stays where it is: it is read by ota-publish.mjs and never copied or printed. It must be
# mode 600 and outside the repo.
set -euo pipefail
die() { echo "ota-preview: $*" >&2; exit 2; }
for a in "$@"; do case $a in --unmerged|--end-preview|--preview-status)
  exec node "$(dirname "$0")/ota-unmerged.mjs" "$@" ;;
esac; done
KEY= HOME_DIR= URL= RV= KEEP= PLATFORM=ios APP_DIR= ROLLBACK= PREVIEW=
while [ $# -gt 0 ]; do
  case $1 in
    --key) KEY=${2:-}; shift 2 ;;
    --paseo-home) HOME_DIR=${2:-}; shift 2 ;;
    --daemon-url) URL=${2:-}; shift 2 ;;
    --runtime-version) RV=${2:-}; shift 2 ;;
    --keep-dist) KEEP=${2:-}; shift 2 ;;
    --app-dir) APP_DIR=${2:-}; shift 2 ;;
    --rollback) ROLLBACK=1; shift ;;
    --preview) PREVIEW=${2:-}; shift 2 ;;   # only from ota-unmerged.mjs, after its checks
    -h|--help) sed -n '2,34p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
done
[ -n "$KEY" ] && [ -n "$HOME_DIR" ] && [ -n "$URL" ] || die "--key, --paseo-home and --daemon-url are required (see --help)"
[ -f "$KEY" ] || die "no key file at $KEY"
TOOLS=$(cd "$(dirname "$0")" && pwd)
APP=$(cd "${APP_DIR:-$TOOLS/..}" && pwd)
REPO=$(git -C "$APP" rev-parse --show-toplevel)
KEY=$(cd "$(dirname "$KEY")" && pwd)/$(basename "$KEY")
case $KEY in "$REPO"/*) die "the private key is inside the repo: keep it outside" ;; esac
perm=$(stat -c %a "$KEY" 2>/dev/null || stat -f %Lp "$KEY")
[ "$perm" = 600 ] || [ "$perm" = 400 ] || die "the private key is mode $perm: chmod 600 it"
case $URL in http://*|https://*) ;; *) die "--daemon-url must start with http:// or https://" ;; esac
URL=${URL%/}
[ -d "$HOME_DIR" ] || die "no paseoHome at $HOME_DIR"
HOME_DIR=$(cd "$HOME_DIR" && pwd)   # absolute: the script cds into the app below
[ -z "$KEEP" ] || { mkdir -p "$KEEP" && KEEP=$(cd "$KEEP" && pwd); }
cd "$APP"
[ -n "$RV" ] || RV=$(node -e 'const {resolveFlavour}=require("./release-flavour.js"); const {otaRuntimeVersion}=require("./ota-config.js"); console.log(otaRuntimeVersion(resolveFlavour().id))')
ASSETS="$URL/api/ota/assets/$PLATFORM/$RV"
if [ -n "$ROLLBACK" ]; then
  node "$TOOLS/ota-publish.mjs" --rollback-to-embedded --platform "$PLATFORM" --runtime-version "$RV" \
    --key "$KEY" --asset-base-url "$ASSETS" --out "$HOME_DIR/ota"
  exit 0
fi
SHA=$(git rev-parse --short=10 HEAD); dirty=$(git status --porcelain -- . | head -1)
case $RV in public-*)
  BASE=${OTA_PUBLISH_BASE:-origin/next}
  [ -n "$PREVIEW" ] || git merge-base --is-ancestor HEAD "$BASE" 2>/dev/null || die "$SHA is not on $BASE: only merged JS goes to a public build (git fetch first?)"
  [ -z "$dirty" ] || die "uncommitted changes in $APP: a public build gets committed JS only" ;;
esac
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
node "$TOOLS/ota-publish.mjs" --dist "$DIST" --platform "$PLATFORM" --runtime-version "$RV" --key "$KEY" \
  --asset-base-url "$ASSETS" --out "$HOME_DIR/ota" --app-dir "$APP" --source-commit "$(git rev-parse HEAD)" ${PREVIEW:+--preview "$PREVIEW"}
[ -n "$PREVIEW" ] || node "$TOOLS/ota-unmerged.mjs" --after-normal-publish --paseo-home "$HOME_DIR" --runtime-version "$RV" --platform "$PLATFORM"
rm -f "$DIST.export.log"
echo "ota-preview: export $((t1 - t0)) s; published to $HOME_DIR/ota/$PLATFORM/$RV in $(( $(date +%s) - t0 )) s. The phone takes it on its next sync and runs it at the next cold start."
