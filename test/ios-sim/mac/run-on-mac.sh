#!/bin/bash
# iOS simulator layer, on the Mac: build a simulator app from a source tree, boot the layer's own
# simulator, install, and run test/ios-sim/run-layer.mjs (journeys, checks, screenshots, text check).
#
#   run-on-mac.sh --src <tree from git archive> --out <results dir> [--update-baselines] [--only <ids>]
#
# Mac rules, in this order: on mains power (charger guard and pmset), then the shared build lock
# (.paseo-build.lock, shared with other workers: never broken; a live holder means exit 75 and the
# caller says so), held for the whole run and released on exit. No signing, no upload: the app is a
# simulator build with code signing off. Uses the Xcode that xcode-select points at; the run
# records which.
#
# Settings (environment): IOS_SIM_ROOT (work folder, default ~/code/paseo-sim/ios-sim),
# IOS_SIM_LOCK, IOS_SIM_BASELINES, IOS_SIM_DEVICE (simulator device type name), IOS_SIM_MAESTRO,
# IOS_SIM_PORT (the layer daemon's port, default 6797), IOS_SIM_LOCK_WAIT (seconds, default 0),
# IOS_SIM_REUSE_APP=1 (reuse the last built app: work on the layer only), IOS_SIM_FLAVOUR (own|public).
set -uo pipefail

SRC="" OUT="" UPDATE="" ONLY=""
while [ $# -gt 0 ]; do
  case "$1" in
    --src) SRC=$2; shift 2 ;;
    --out) OUT=$2; shift 2 ;;
    --update-baselines) UPDATE=1; shift ;;
    --only) ONLY=$2; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -n "$SRC" ] && [ -n "$OUT" ] || { echo "usage: run-on-mac.sh --src <dir> --out <dir> [--update-baselines] [--only ids]" >&2; exit 2; }

ROOT=${IOS_SIM_ROOT:-$HOME/code/paseo-sim/ios-sim}
LOCK=${IOS_SIM_LOCK:-$HOME/code/paseo-sim/.paseo-build.lock}
SIM_NAME=dinobot-ios-sim
PORT=${IOS_SIM_PORT:-6797}
FLAVOUR=${IOS_SIM_FLAVOUR:-own}
# Maestro and its JDK live user-local under ~/.maestro (maestro/, jdk/); nothing in shell profiles.
[ -z "${JAVA_HOME:-}" ] && [ -d "$HOME/.maestro/jdk/Contents/Home" ] && export JAVA_HOME="$HOME/.maestro/jdk/Contents/Home"
[ -n "${JAVA_HOME:-}" ] && export PATH="$JAVA_HOME/bin:$PATH"
export MAESTRO_CLI_NO_ANALYTICS=1 MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true
MAESTRO=${IOS_SIM_MAESTRO:-$(command -v maestro || echo "$HOME/.maestro/maestro/bin/maestro")}
mkdir -p "$OUT" "$ROOT"
rm -f "$OUT/exit"
LOG="$OUT/run.log"
exec > >(tee -a "$LOG") 2>&1
step() { echo "$(date -u +%H:%M:%SZ) $*"; }
# Every exit, early or not, leaves its code in <out>/exit (run.sh follows a detached run by it).
CLEANUP=""
# The incoming tree (a git archive copy under $ROOT/src) is consumed by the run: its files are copied
# into $ROOT/tree, and it is removed on every exit (pass, fail or not run). The last run's tree stays
# at $ROOT/tree until the next run; the commit is in tools.json. (Before 11 Dec a failed run kept its
# 2.6 GB copy with its own node_modules: 46 of them filled ~100 GiB.)
IN_SRC=${SRC%/}
case "$IN_SRC" in "$ROOT"/src/?*) ;; *) IN_SRC="" ;; esac
PRUNE=""
on_exit() {
  local rc=$?
  [ -n "$CLEANUP" ] && cleanup
  [ -n "$IN_SRC" ] && rm -rf "$IN_SRC"
  echo "$rc" > "$OUT/exit"
}
trap on_exit EXIT
fail() { step "FAIL $*"; echo "ios-sim FAILED: $*" > "$OUT/summary.txt"; exit "${2:-1}"; }

# 1. Power. 75 = "not now" (the caller retries later); nothing has been touched.
if [ -x "$HOME/.charger-watch/bin/charger-guard" ] && ! "$HOME/.charger-watch/bin/charger-guard"; then
  echo "ios-sim SKIPPED: on battery (charger-guard)" > "$OUT/summary.txt"; step "on battery (charger-guard): stop"; exit 75
fi
if ! pmset -g batt | head -1 | grep -q "AC Power"; then
  echo "ios-sim SKIPPED: on battery (pmset)" > "$OUT/summary.txt"; step "on battery (pmset): stop"; exit 75
fi
step "power: $(pmset -g batt | head -1)"

# 2. The shared build lock. shlock only takes it when it is absent or its holder is dead; a live
#    holder is never broken.
waited=0
until shlock -f "$LOCK" -p $$; do
  if [ "$waited" -ge "${IOS_SIM_LOCK_WAIT:-0}" ]; then
    echo "ios-sim SKIPPED: build lock held by pid $(cat "$LOCK" 2>/dev/null)" > "$OUT/summary.txt"
    step "build lock held by live pid $(cat "$LOCK" 2>/dev/null): not breaking it"; exit 75
  fi
  sleep 10; waited=$((waited + 10))
done
UDID="" RUN_SRC=""
cleanup() {
  [ -n "$UDID" ] && xcrun simctl shutdown "$UDID" >/dev/null 2>&1
  # Old trees, results and TestFlight DerivedData go while the lock is still ours (prune.sh).
  [ -n "$PRUNE" ] && bash "$PRUNE" --root "$ROOT" --dd "$(dirname "$ROOT")/dd" --except "$IN_SRC" 2>&1 | tail -50
  # release only our own lock
  [ "$(cat "$LOCK" 2>/dev/null)" = "$$" ] && rm -f "$LOCK"
  step "lock released"
}
CLEANUP=1
trap 'exit 130' INT TERM
step "build lock taken (pid $$)"
# One fixed path for the tree, reused by every run. The app shows some of its paths (the fixture
# plugins' directories on the Plugins page), so a path with the run's stamp in it changed the home
# screen on every run and failed its screen diff and text check. The run's tree is synced into it;
# node_modules folders stay between runs (pnpm install --frozen-lockfile brings them in line), so
# one checkout's worth of disk is used, not one per run. Everything else not in the commit goes.
STABLE="$ROOT/tree"
mkdir -p "$STABLE"
rsync -a --delete --exclude node_modules "$SRC/" "$STABLE/" || fail "could not sync the tree into $STABLE"
[ -f "$STABLE/test/ios-sim/mac/prune.sh" ] && PRUNE="$STABLE/test/ios-sim/mac/prune.sh"
RUN_SRC=$SRC SRC=$STABLE
step "tree at $SRC for this run (synced from $RUN_SRC, node_modules kept)"
# No idle or system sleep while the run lasts (-s holds on mains power; a sleeping Mac stalls the
# daemon, drops the ssh session and fails the run).
caffeinate -i -s -m -w $$ &

# 3. Tools in use (recorded, never installed or changed).
XCODE=$(xcodebuild -version 2>/dev/null | tr '\n' ' ')
step "xcode: $XCODE ($(xcode-select -p))"
step "node: $(node -v), java: $(java -version 2>&1 | head -1), maestro: $("$MAESTRO" --version 2>/dev/null | tail -1)"
[ -x "$MAESTRO" ] || command -v "$MAESTRO" >/dev/null || fail "maestro not found (set IOS_SIM_MAESTRO)"
printf '{"xcode":"%s","node":"%s","maestro":"%s","java":"%s","commit":"%s"}\n' "$XCODE" "$(node -v)" "$("$MAESTRO" --version 2>/dev/null | tail -1)" "$(java -version 2>&1 | head -1 | tr -d '"')" "$(cat "$SRC/COMMIT" 2>/dev/null)" > "$OUT/tools.json"

# 4. Build: server (the layer's daemon), then the app for the simulator, Release (the bundle is
#    embedded and compiled by Hermes, as on a phone), no signing. Flavour IOS_SIM_FLAVOUR, default
#    "own": the public flavour pairs only through a Tailscale address with E2EE, so it cannot pair
#    with the layer's loopback daemon; the features the layer checks are the same code in both.
cd "$SRC/paseo" || fail "no paseo tree in $SRC"
step "pnpm install (frozen lockfile)"
CI=true "$SRC/build/pnpm.sh" install --frozen-lockfile > "$OUT/pnpm-install.log" 2>&1 || fail "pnpm install (see pnpm-install.log)"
step "build server"
{ npm run build:server-deps && npm run build --workspace=@getpaseo/server; } > "$OUT/build-server.log" 2>&1 || fail "server build (see build-server.log)"
# The bots plugin (the group-chat check) runs from the tree; without it that check fails, the rest run.
if [ -d "$SRC/plugins/bots" ]; then
  step "pnpm install (plugins/bots)"
  (cd "$SRC/plugins/bots" && CI=true "$SRC/build/pnpm.sh" install --frozen-lockfile) > "$OUT/pnpm-install-bots.log" 2>&1 || step "plugins/bots pnpm install failed (see pnpm-install-bots.log)"
fi
step "build app deps"
npm run build --workspace=@getpaseo/expo-two-way-audio > "$OUT/build-app-deps.log" 2>&1 || fail "app deps build (see build-app-deps.log)"
cd packages/app || fail "no app package"
DD="$ROOT/derived-data"
# IOS_SIM_REUSE_APP=1 (for work on the layer itself): skip prebuild and xcodebuild and install the
# app the last build left in derived-data; the run records which commit that app came from.
if [ "${IOS_SIM_REUSE_APP:-}" = 1 ] && grep -qF "($FLAVOUR flavour)" "$DD/built-commit" 2>/dev/null; then
step "reusing the app built from $(cat "$DD/built-commit") (IOS_SIM_REUSE_APP=1)"
else
step "expo prebuild ($FLAVOUR flavour)"
PASEO_FLAVOUR=$FLAVOUR CI=1 npx expo prebuild --platform ios --clean > "$OUT/prebuild.log" 2>&1 || fail "expo prebuild (see prebuild.log)"
WS=$(ls -d ios/*.xcworkspace 2>/dev/null | head -1)
[ -n "$WS" ] || fail "no Xcode workspace after prebuild"
SCHEME=$(basename "$WS" .xcworkspace)
step "xcodebuild $SCHEME (Release, iphonesimulator)"
t0=$(date +%s)
# Simulator only and arm64 only (this Mac's simulators). Each target keeps its own deployment
# target: prebuild raises pods below the app's minimum (plugins/with-ios-pods-min-target.js).
PASEO_FLAVOUR=$FLAVOUR xcodebuild -workspace "$WS" -scheme "$SCHEME" -configuration Release -sdk iphonesimulator \
  -destination "generic/platform=iOS Simulator" -derivedDataPath "$DD" ONLY_ACTIVE_ARCH=YES ARCHS=arm64 \
  CODE_SIGNING_ALLOWED=NO build > "$OUT/xcodebuild.log" 2>&1 \
  || { grep -E "error:|\*\* BUILD" "$OUT/xcodebuild.log" | head -20; fail "xcodebuild (see xcodebuild.log)"; }
step "built in $(( $(date +%s) - t0 )) s"
# Each flavour builds its own product (own: Paseo.app, public: DinoBot.app) into the same
# derived data, so the app is picked by the scheme, never the first .app found.
echo "$DD/Build/Products/Release-iphonesimulator/$SCHEME.app" > "$DD/built-app"
echo "$(cat "$SRC/COMMIT" 2>/dev/null) ($FLAVOUR flavour)" > "$DD/built-commit"
fi
APP=$(cat "$DD/built-app" 2>/dev/null)
[ -d "$APP" ] || fail "no built app at $APP"
APP_ID=$(/usr/libexec/PlistBuddy -c "Print CFBundleIdentifier" "$APP/Info.plist")
SCHEME_URL=$(/usr/libexec/PlistBuddy -c "Print CFBundleURLTypes:0:CFBundleURLSchemes:0" "$APP/Info.plist" 2>/dev/null || echo dinobot)
step "app $APP_ID ($(basename "$APP"), link scheme $SCHEME_URL)"

# 5. The layer's own simulator: created once, erased every run, status bar fixed for screenshots.
DEVICE=${IOS_SIM_DEVICE:-iPhone 16 Pro}
RUNTIME=$(xcrun simctl list runtimes -j | node -e 'const r=JSON.parse(require("fs").readFileSync(0)).runtimes.filter(x=>x.isAvailable&&x.platform==="iOS").sort((a,b)=>a.version.localeCompare(b.version,undefined,{numeric:true}));console.log(r.at(-1)?.identifier??"")')
[ -n "$RUNTIME" ] || fail "no iOS simulator runtime installed"
UDID=$(xcrun simctl list devices -j | node -e 'const d=JSON.parse(require("fs").readFileSync(0)).devices;const want=process.argv[1],rt=process.argv[2];console.log((d[rt]||[]).find(x=>x.name===want&&x.isAvailable)?.udid??"")' "$SIM_NAME" "$RUNTIME")
if [ -z "$UDID" ]; then
  TYPE=$(xcrun simctl list devicetypes -j | node -e 'const t=JSON.parse(require("fs").readFileSync(0)).devicetypes;const w=process.argv[1];const hit=t.find(x=>x.name===w)??t.filter(x=>/^iPhone \d+ Pro$/.test(x.name)).at(-1);console.log(hit?.identifier??"")' "$DEVICE")
  [ -n "$TYPE" ] || fail "no simulator device type for $DEVICE"
  UDID=$(xcrun simctl create "$SIM_NAME" "$TYPE" "$RUNTIME") || fail "simctl create"
  step "created simulator $SIM_NAME ($TYPE, $RUNTIME)"
fi
DEV_TYPE=$(xcrun simctl list devices -j | node -e 'const d=JSON.parse(require("fs").readFileSync(0)).devices;for(const l of Object.values(d))for(const x of l)if(x.udid===process.argv[1])console.log(x.deviceTypeIdentifier.split(".").pop())' "$UDID")
xcrun simctl shutdown "$UDID" >/dev/null 2>&1
xcrun simctl erase "$UDID" || fail "simctl erase"
xcrun simctl boot "$UDID" || fail "simctl boot"
xcrun simctl bootstatus "$UDID" -b > /dev/null || fail "simulator did not finish booting"
xcrun simctl status_bar "$UDID" override --time "9:41" --dataNetwork wifi --wifiMode active --wifiBars 3 \
  --cellularMode active --cellularBars 4 --batteryState charged --batteryLevel 100 || true
xcrun simctl install "$UDID" "$APP" || fail "simctl install"
step "simulator $UDID ($DEV_TYPE, $RUNTIME) booted, app installed"

# 6. OCR helper (Apple Vision), compiled once per source change.
OCR="$ROOT/bin/ocr-$(shasum "$SRC/test/ios-sim/mac/ocr.swift" | cut -c1-12)"
if [ ! -x "$OCR" ]; then
  mkdir -p "$ROOT/bin"
  swiftc -O "$SRC/test/ios-sim/mac/ocr.swift" -o "$OCR" > "$OUT/ocr-build.log" 2>&1 || { step "ocr build failed (text check runs on the tree only)"; OCR=""; }
fi

# 7. The layer.
BASE=${IOS_SIM_BASELINES:-$ROOT/baselines}/$DEV_TYPE-${RUNTIME##*.}
step "running the layer (baselines $BASE)"
# The device log of the app and its WebViews (WebContent) while the layer runs: device.log. A failed
# journey is then read from the app's own errors (JS console errors, native exceptions), not guessed.
APP_EXEC=$(/usr/libexec/PlistBuddy -c "Print CFBundleExecutable" "$APP/Info.plist")
xcrun simctl spawn "$UDID" log stream --style compact --level debug \
  --predicate "process == \"$APP_EXEC\" OR process CONTAINS \"WebContent\"" > "$OUT/device.log" 2>&1 &
LOG_PID=$!
node "$SRC/test/ios-sim/run-layer.mjs" --tree "$SRC/paseo" --udid "$UDID" --app-id "$APP_ID" --scheme "$SCHEME_URL" \
  --out "$OUT" --baselines "$BASE" --port "$PORT" --maestro "$MAESTRO" ${OCR:+--ocr "$OCR"} ${UPDATE:+--update-baselines} ${ONLY:+--only "$ONLY"}
rc=$?
kill "$LOG_PID" 2>/dev/null
step "layer exit $rc: $(head -1 "$OUT/summary.txt")"
exit $rc
