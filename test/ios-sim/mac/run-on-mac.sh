#!/bin/bash
# iOS simulator layer, on the Mac: build a simulator app from a source tree, boot the layer's own
# simulator, install, and run test/ios-sim/run-layer.mjs (journeys, checks, screenshots, text check).
#
#   run-on-mac.sh --src <tree from git archive> --out <results dir> [--update-baselines] [--only <ids>]
#
# Mac rules, in this order: on mains power (charger guard and pmset); then a sim slot (one of
# IOS_SIM_MAX_PARALLEL, default 3: its own tree, port and simulator; mac/slots.sh), held for the
# whole run; then, only if the commit's app is not in the per-commit app cache, the shared build
# lock (.paseo-build.lock, shared with other workers: never broken) around prebuild and xcodebuild.
# No free slot or a build lock held past IOS_SIM_LOCK_WAIT means exit 75 and the caller says so.
# No signing, no upload: the app is a simulator build with code signing off. Uses the Xcode that
# xcode-select points at; the run records which.
#
# Settings (environment): IOS_SIM_ROOT (work folder, default ~/code/paseo-sim/ios-sim),
# IOS_SIM_LOCK, IOS_SIM_BASELINES, IOS_SIM_DEVICE (simulator device type name), IOS_SIM_MAESTRO,
# IOS_SIM_PORT (base port: slot n's daemon listens on IOS_SIM_PORT + 10n, default 6797 + 10n),
# IOS_SIM_LOCK_WAIT (seconds to wait for a slot and then the build lock, together; default 0),
# IOS_SIM_MAX_PARALLEL (slots, default 3), IOS_SIM_APP_CACHE=0 (rebuild even if an app with the
# same inputs, APPKEY, is cached), IOS_SIM_PREBUILD_CACHE=0 (prebuild even if the slot's ios/ has
# the same native inputs), IOS_SIM_REUSE_APP=1 (reuse the last built app of any commit: work on the layer only),
# IOS_SIM_FLAVOUR (own|public), IOS_SIM_MODELS (local speech models for dictation-restart, default
# ~/code/paseo-sim/models/local-speech), IOS_SIM_SIMSLIM=0 (leave the simulator's daemons stock; by default
# simslim slims it, see mac/slots.sh), IOS_SIM_SIMSLIM_PROFILE (default mac/simslim.json),
# IOS_SIM_DRIVER (xcuitest, the default: the flows talk to Maestro's XCTest runner directly, one
# runner per run on the slot's driver port; maestro: one `maestro test` per flow, as before).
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

HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=slots.sh
. "$HERE/slots.sh"
ROOT=${IOS_SIM_ROOT:-$HOME/code/paseo-sim/ios-sim}
# The real path, letter case included: on a case-insensitive disk ~/code may really be ~/Code, and
# Xcode then records both spellings in DerivedData's module cache, which fails the next build in it
# ("module ... is defined in both").
mkdir -p "$ROOT" && ROOT=$(cd "$ROOT" && pwd -P)
LOCK=${IOS_SIM_LOCK:-$HOME/code/paseo-sim/.paseo-build.lock}
FLAVOUR=${IOS_SIM_FLAVOUR:-own}
# Local speech models for the dictation check (parakeet int8 and silero-vad, as in a daemon's
# models/local-speech). Not downloaded here: copied once from a host that has them.
MODELS=${IOS_SIM_MODELS:-$(dirname "$ROOT")/models/local-speech}
# Maestro and its JDK live user-local under ~/.maestro (maestro/, jdk/); nothing in shell profiles.
[ -z "${JAVA_HOME:-}" ] && [ -d "$HOME/.maestro/jdk/Contents/Home" ] && export JAVA_HOME="$HOME/.maestro/jdk/Contents/Home"
[ -n "${JAVA_HOME:-}" ] && export PATH="$JAVA_HOME/bin:$PATH"
export MAESTRO_CLI_NO_ANALYTICS=1 MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true
MAESTRO=${IOS_SIM_MAESTRO:-$(command -v maestro || echo "$HOME/.maestro/maestro/bin/maestro")}
DRIVER=${IOS_SIM_DRIVER:-xcuitest}
case "$DRIVER" in xcuitest|maestro) ;; *) echo "IOS_SIM_DRIVER is xcuitest or maestro, not $DRIVER" >&2; exit 2 ;; esac
mkdir -p "$OUT" "$ROOT"
rm -f "$OUT/exit"
LOG="$OUT/run.log"
exec > >(tee -a "$LOG") 2>&1
step() { echo "$(date -u +%H:%M:%SZ) $*"; }
T_START=$SECONDS
DEADLINE=$((SECONDS + ${IOS_SIM_LOCK_WAIT:-0}))
left() { local l=$((DEADLINE - SECONDS)); [ "$l" -gt 0 ] && echo "$l" || echo 0; }
# Every exit, early or not, leaves its code in <out>/exit (run.sh follows a detached run by it).
CLEANUP=""
# The incoming tree (a copy under $ROOT/src) is consumed by the run: its files are copied into the
# slot's tree, and it is removed on every exit (pass, fail or not run). The last run's tree stays in
# the slot's tree until that slot's next run; the commit is in tools.json. (Before 11 Dec a failed
# run kept its 2.6 GB copy with its own node_modules: 46 of them filled ~100 GiB.)
IN_SRC=${SRC%/}
case "$IN_SRC" in "$ROOT"/src/?*) ;; *) IN_SRC="" ;; esac
PRUNE="" SLOT="" BUILD_LOCKED=""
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

# 2. A sim slot. shlock only takes a slot lock when it is absent or its holder is dead.
UDID="" RUN_SRC=""
cleanup() {
  [ -n "$UDID" ] && xcrun simctl shutdown "$UDID" >/dev/null 2>&1
  [ -n "$BUILD_LOCKED" ] && sim_release_build_lock "$LOCK" $$
  # Old trees, results and cached apps go (prune.sh). The TestFlight build DerivedData only while
  # the build lock is free and ours for the moment: a TestFlight build holds it while it builds.
  if [ -n "$PRUNE" ]; then
    if sim_take_build_lock "$LOCK" $$ 0; then
      bash "$PRUNE" --root "$ROOT" --dd "$(dirname "$ROOT")/dd" --except "$IN_SRC" 2>&1 | tail -50
      sim_release_build_lock "$LOCK" $$
    else
      bash "$PRUNE" --root "$ROOT" --except "$IN_SRC" 2>&1 | tail -50
    fi
  fi
  sim_release_slot "$ROOT" "$SLOT" $$
  step "slot ${SLOT:-?} released"
}
CLEANUP=1
trap 'exit 130' INT TERM
if ! SLOT=$(sim_take_slot "$ROOT" $$ "$(left)"); then
  SLOT=""
  echo "ios-sim SKIPPED: all $(sim_max) sim slots busy ($(sim_busy "$ROOT" | paste -sd' ' -))" > "$OUT/summary.txt"
  step "all $(sim_max) sim slots busy ($(sim_busy "$ROOT" | paste -sd' ' -)): not breaking them"; exit 75
fi
PORT=$(sim_port "$SLOT")
DRIVER_PORT=$(sim_driver_port "$SLOT")
SIM_NAME=$(sim_name "$SLOT")
step "sim slot $SLOT of $(sim_max) taken (pid $$; port $PORT, $DRIVER driver port $DRIVER_PORT, simulator $SIM_NAME) after $((SECONDS - T_START)) s"
# The slot's own tree, at one fixed path per slot, reused by that slot's runs. The app shows some
# of its paths (the fixture plugins' directories on the Plugins page): a path with the run's stamp
# in it changed the home screen on every run. sim<n> has the length of the old "tree", so the paths
# wrap the same in every slot; their text is masked in screens.json. node_modules stay between runs
# (pnpm install --frozen-lockfile brings them in line), so each slot costs one checkout's disk.
STABLE=$(sim_tree "$ROOT" "$SLOT")
mkdir -p "$STABLE"
rsync -a --delete --exclude node_modules --exclude /paseo/packages/app/ios "$SRC/" "$STABLE/" || fail "could not sync the tree into $STABLE"
[ -f "$STABLE/test/ios-sim/mac/prune.sh" ] && PRUNE="$STABLE/test/ios-sim/mac/prune.sh"
RUN_SRC=$SRC SRC=$STABLE
COMMIT=$(cat "$SRC/COMMIT" 2>/dev/null)
# The app cache key: APPKEY (run.sh: a hash of everything that goes into the app) when there is one,
# so commits that leave the app's inputs alone share one build; else the commit.
APPKEY=$(cat "$SRC/APPKEY" 2>/dev/null)
CKEY=${APPKEY:+app-$APPKEY}; CKEY=${CKEY:-$COMMIT}
step "tree at $SRC for this run (synced from $RUN_SRC, node_modules kept)"
# No idle or system sleep while the run lasts (-s holds on mains power; a sleeping Mac stalls the
# daemon, drops the ssh session and fails the run).
caffeinate -i -s -m -w $$ &

# 3. Tools in use (recorded, never installed or changed).
XCODE=$(xcodebuild -version 2>/dev/null | tr '\n' ' ')
step "xcode: $XCODE ($(xcode-select -p))"
step "node: $(node -v), java: $(java -version 2>&1 | head -1), maestro: $("$MAESTRO" --version 2>/dev/null | tail -1)"
[ -x "$MAESTRO" ] || command -v "$MAESTRO" >/dev/null || fail "maestro not found (set IOS_SIM_MAESTRO)"
TOOLS_BASE=$(printf '"xcode":"%s","node":"%s","maestro":"%s","java":"%s","commit":"%s","slot":%s,"driver":"%s"' "$XCODE" "$(node -v)" "$("$MAESTRO" --version 2>/dev/null | tail -1)" "$(java -version 2>&1 | head -1 | tr -d '"')" "$COMMIT" "$SLOT" "$DRIVER")
printf '{%s}\n' "$TOOLS_BASE" > "$OUT/tools.json"

# 4. Build: server (the layer's daemon) in the slot's tree, no lock needed. Then the app for the
#    simulator, Release (the bundle is embedded and compiled by Hermes, as on a phone), no signing,
#    under the build lock, unless this commit's app is cached. Flavour IOS_SIM_FLAVOUR, default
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
# Each slot builds into its own DerivedData: Xcode's incremental build keys on the source path.
DD="$ROOT/derived-data-$SLOT"
APP="" APP_FROM=""
if [ "${IOS_SIM_REUSE_APP:-}" = 1 ] && APP=$(sim_last_app "$ROOT" "$FLAVOUR"); then
  # IOS_SIM_REUSE_APP=1 (for work on the layer itself): the last app built for any commit.
  APP_FROM="reused $(cat "$(dirname "$APP")/commit" 2>/dev/null)"
  step "reusing the app built from $(cat "$(dirname "$APP")/commit" 2>/dev/null) (IOS_SIM_REUSE_APP=1)"
elif APP=$(sim_cached_app "$ROOT" "$CKEY" "$FLAVOUR"); then
  APP_FROM="cached"; touch "$(dirname "$APP")"
  step "app for ${CKEY:0:16} ($FLAVOUR flavour, built from $(cat "$(dirname "$APP")/commit" 2>/dev/null)) is cached: no build, no build lock"
else
  APP=""
  step "waiting for the build lock or this commit's app in the cache (up to $(left) s)"
  if ! GOT=$(sim_build_lock_or_cache "$ROOT" "$CKEY" "$FLAVOUR" "$LOCK" $$ "$(left)"); then
    echo "ios-sim SKIPPED: build lock held by pid $(cat "$LOCK" 2>/dev/null)" > "$OUT/summary.txt"
    step "build lock held by live pid $(cat "$LOCK" 2>/dev/null): not breaking it"; exit 75
  fi
  if [ "$GOT" != lock ]; then
    APP=$GOT APP_FROM="cached"
    step "app of ${COMMIT:0:12} was built by another run while waiting: using it, no build lock"
  else
  BUILD_LOCKED=1
  step "build lock taken (pid $$) after $((SECONDS - T_START)) s"
  # Another run may have built this commit while we waited.
  if APP=$(sim_cached_app "$ROOT" "$CKEY" "$FLAVOUR"); then
    APP_FROM="cached"; step "app of ${COMMIT:0:12} was built while waiting: using it"
  else
    APP=""
    # Prebuild (~4.5 min) only when the native project would come out different: the slot keeps
    # its ios/ between runs (the sync above leaves it), stamped with the Expo fingerprint (native
    # config, config plugins, autolinked native modules, app.config output) it was made from, plus
    # a hash of the app's own native folders. Own flavour only: the public flavour's prebuild also
    # rewrites sources (plugins/with-flavour-sources.js), so it always runs.
    PBKEY=""
    if [ "$FLAVOUR" = own ] && [ "${IOS_SIM_PREBUILD_CACHE:-1}" != 0 ] && [ -f ../../node_modules/@expo/fingerprint/bin/cli.js ]; then
      FPH=$(PASEO_FLAVOUR=$FLAVOUR CI=1 node ../../node_modules/@expo/fingerprint/bin/cli.js fingerprint:generate --platform ios 2>"$OUT/fingerprint.log" \
            | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).hash||"")}catch{}})')
      NAT=$(find targets plugins modules app.config.js package.json ../../pnpm-lock.yaml ../../patches -type f 2>/dev/null | LC_ALL=C sort | xargs shasum 2>/dev/null | shasum | cut -c1-40)
      [ -n "$FPH" ] && [ -n "$NAT" ] && PBKEY="fp $FPH nat $NAT xcode $(xcodebuild -version 2>/dev/null | tr '\n' ' ')"
    fi
    WS=$(ls -d ios/*.xcworkspace 2>/dev/null | head -1)
    if [ -n "$PBKEY" ] && [ -n "$WS" ] && [ "$(cat ios/.ios-sim-prebuild 2>/dev/null)" = "$PBKEY" ]; then
      step "expo prebuild skipped: this slot's ios/ was made from the same native inputs (fingerprint ${FPH:0:12})"
    else
      step "expo prebuild ($FLAVOUR flavour)"
      PASEO_FLAVOUR=$FLAVOUR CI=1 npx expo prebuild --platform ios --clean > "$OUT/prebuild.log" 2>&1 || fail "expo prebuild (see prebuild.log)"
      [ -n "$PBKEY" ] && echo "$PBKEY" > ios/.ios-sim-prebuild
    fi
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
      || { grep -q "is defined in both" "$OUT/xcodebuild.log" \
           && step "stale module cache (two spellings of one path): clearing it and building again" \
           && rm -rf "$DD/ModuleCache.noindex" && mv "$OUT/xcodebuild.log" "$OUT/xcodebuild-1.log" \
           && PASEO_FLAVOUR=$FLAVOUR xcodebuild -workspace "$WS" -scheme "$SCHEME" -configuration Release -sdk iphonesimulator \
                -destination "generic/platform=iOS Simulator" -derivedDataPath "$DD" ONLY_ACTIVE_ARCH=YES ARCHS=arm64 \
                CODE_SIGNING_ALLOWED=NO build > "$OUT/xcodebuild.log" 2>&1; } \
      || { grep -E "error:|\*\* BUILD" "$OUT/xcodebuild.log" | head -20; fail "xcodebuild (see xcodebuild.log)"; }
    step "built in $(( $(date +%s) - t0 )) s"
    # Each flavour builds its own product (own: Paseo.app, public: DinoBot.app) into the same
    # derived data, so the app is picked by the scheme, never the first .app found.
    BUILT="$DD/Build/Products/Release-iphonesimulator/$SCHEME.app"
    [ -d "$BUILT" ] || fail "no built app at $BUILT"
    APP=$(sim_store_app "$ROOT" "${CKEY:-unknown}" "$FLAVOUR" "$BUILT") || fail "could not copy the app into the app cache"
    echo "$COMMIT ($FLAVOUR flavour)" > "$(dirname "$APP")/commit"
    APP_FROM="built"
  fi
  sim_release_build_lock "$LOCK" $$; BUILD_LOCKED=""
  step "build lock released"
  fi
fi
[ -d "$APP" ] || fail "no built app at $APP"
printf '{%s,"app":"%s","app_key":"%s","app_commit":"%s"}\n' "$TOOLS_BASE" "$APP_FROM" "$APPKEY" "$(cat "$(dirname "$APP")/commit" 2>/dev/null | cut -d' ' -f1)" > "$OUT/tools.json"
APP_ID=$(/usr/libexec/PlistBuddy -c "Print CFBundleIdentifier" "$APP/Info.plist")
SCHEME_URL=$(/usr/libexec/PlistBuddy -c "Print CFBundleURLTypes:0:CFBundleURLSchemes:0" "$APP/Info.plist" 2>/dev/null || echo dinobot)
step "app $APP_ID ($(basename "$APP"), $APP_FROM, link scheme $SCHEME_URL)"

# 5. The slot's own simulator: cloned once from the base device (never booted), erased every run,
#    status bar fixed for screenshots.
DEVICE=${IOS_SIM_DEVICE:-iPhone 16 Pro}
RUNTIME=$(xcrun simctl list runtimes -j | node -e 'const r=JSON.parse(require("fs").readFileSync(0)).runtimes.filter(x=>x.isAvailable&&x.platform==="iOS").sort((a,b)=>a.version.localeCompare(b.version,undefined,{numeric:true}));console.log(r.at(-1)?.identifier??"")')
[ -n "$RUNTIME" ] || fail "no iOS simulator runtime installed"
find_sim() { xcrun simctl list devices -j | node -e 'const d=JSON.parse(require("fs").readFileSync(0)).devices;const want=process.argv[1],rt=process.argv[2];console.log((d[rt]||[]).find(x=>x.name===want&&x.isAvailable)?.udid??"")' "$1" "$RUNTIME"; }
UDID=$(find_sim "$SIM_NAME")
if [ -z "$UDID" ]; then
  # Creating the base and cloning it are serialised between slots (a clone needs its source shut down).
  until shlock -f "$ROOT/slots/simctl.lock" -p $$; do sleep 2; done
  BASE_UDID=$(find_sim "$SIM_BASE_NAME")
  if [ -z "$BASE_UDID" ]; then
    TYPE=$(xcrun simctl list devicetypes -j | node -e 'const t=JSON.parse(require("fs").readFileSync(0)).devicetypes;const w=process.argv[1];const hit=t.find(x=>x.name===w)??t.filter(x=>/^iPhone \d+ Pro$/.test(x.name)).at(-1);console.log(hit?.identifier??"")' "$DEVICE")
    [ -n "$TYPE" ] && BASE_UDID=$(xcrun simctl create "$SIM_BASE_NAME" "$TYPE" "$RUNTIME") && step "created base simulator $SIM_BASE_NAME ($TYPE, $RUNTIME)"
  fi
  [ -n "$BASE_UDID" ] && UDID=$(xcrun simctl clone "$BASE_UDID" "$SIM_NAME")
  rm -f "$ROOT/slots/simctl.lock"
  [ -n "$UDID" ] || fail "could not create or clone the simulator $SIM_NAME"
  step "cloned simulator $SIM_NAME from $SIM_BASE_NAME"
fi
DEV_TYPE=$(xcrun simctl list devices -j | node -e 'const d=JSON.parse(require("fs").readFileSync(0)).devices;for(const l of Object.values(d))for(const x of l)if(x.udid===process.argv[1])console.log(x.deviceTypeIdentifier.split(".").pop())' "$UDID")
xcrun simctl shutdown "$UDID" >/dev/null 2>&1
# simslim, while shut down: once per simulator and profile (a new clone starts stock; erase keeps it).
t0=$SECONDS
SLIM=$(sim_slim_shutdown "$ROOT" "$SLOT" "$UDID")
[ "$SLIM" = slimmed ] && step "simslim: slimmed $SIM_NAME ($(sim_slim_profile)) in $((SECONDS - t0)) s"
xcrun simctl shutdown "$UDID" >/dev/null 2>&1
xcrun simctl erase "$UDID" || fail "simctl erase"
xcrun simctl boot "$UDID" || fail "simctl boot"
xcrun simctl bootstatus "$UDID" -b > /dev/null || fail "simulator did not finish booting"
[ "$SLIM" = off ] || [ "$SLIM" = missing ] || SLIM="$SLIM,$(sim_slim_verify "$ROOT" "$SLOT" "$UDID")"
step "simslim: $SLIM; memory after boot: $(sim_measure "$UDID")"
TOOLS_BASE+=$(printf ',"simslim":"%s"' "$SLIM")
printf '{%s,"app":"%s","app_key":"%s","app_commit":"%s"}\n' "$TOOLS_BASE" "$APP_FROM" "$APPKEY" "$(cat "$(dirname "$APP")/commit" 2>/dev/null | cut -d' ' -f1)" > "$OUT/tools.json"
xcrun simctl status_bar "$UDID" override --time "9:41" --dataNetwork wifi --wifiMode active --wifiBars 3 \
  --cellularMode active --cellularBars 4 --batteryState charged --batteryLevel 100 || true
xcrun simctl install "$UDID" "$APP" || fail "simctl install"
# The dictation check records from the simulator's microphone: grant it, so no prompt shows.
xcrun simctl privacy "$UDID" grant microphone "$APP_ID" || step "could not grant the microphone (dictation-restart will fail)"
step "simulator $UDID ($DEV_TYPE, $RUNTIME) booted, app installed"

# 6. OCR helper (Apple Vision), compiled once per source change (to a temporary name, then moved:
#    two slots may compile it at once).
OCR="$ROOT/bin/ocr-$(shasum "$SRC/test/ios-sim/mac/ocr.swift" | cut -c1-12)"
if [ ! -x "$OCR" ]; then
  mkdir -p "$ROOT/bin"
  if swiftc -O "$SRC/test/ios-sim/mac/ocr.swift" -o "$OCR.tmp.$$" > "$OUT/ocr-build.log" 2>&1; then mv -f "$OCR.tmp.$$" "$OCR"
  else rm -f "$OCR.tmp.$$"; step "ocr build failed (text check runs on the tree only)"; OCR=""; fi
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
  --out "$OUT" --baselines "$BASE" --port "$PORT" --driver-port "$DRIVER_PORT" --maestro "$MAESTRO" \
  --driver "$DRIVER" --runner-cache "$ROOT/xctest-runner" --models "$MODELS" ${OCR:+--ocr "$OCR"} ${UPDATE:+--update-baselines} ${ONLY:+--only "$ONLY"}
rc=$?
kill "$LOG_PID" 2>/dev/null
step "simulator memory after the layer: $(sim_measure "$UDID")"
step "layer exit $rc: $(head -1 "$OUT/summary.txt")"
exit $rc
