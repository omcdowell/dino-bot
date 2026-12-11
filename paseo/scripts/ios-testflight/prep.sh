#!/bin/zsh
# prep.sh (on the Mac, from the checkout it builds): pnpm install, app deps, app checks (tsgo, one
# vitest file), the resolved public-flavour config, expo prebuild, pod install, and checks of the
# native project. No secrets. Needs the build lock (lock.sh take).
#   SKIP_INSTALL=1  keep node_modules and the built app deps (a re-run)
#   SKIP_CHECKS=1   skip tsgo and vitest
set -u
source ${0:A:h}/common.zsh
tf_require_lock

cd $ROOT
if [[ -z ${SKIP_INSTALL:-} ]]; then
  echo "== pnpm install $(date)"
  CI=true nice $REPO/build/pnpm.sh install --frozen-lockfile > $L/pnpm-install.log 2>&1 \
    || { tail -20 $L/pnpm-install.log; echo "== done FAIL pnpm install"; exit 1; }
  echo "== app deps $(date)"
  nice npm run build:app-deps > $L/app-deps.log 2>&1 || { tail -20 $L/app-deps.log; echo "== done FAIL app deps"; exit 1; }
fi
cd $APP
if [[ -z ${SKIP_CHECKS:-} ]]; then
  echo "== tsgo $(date)"; nice npx tsgo --noEmit > $L/tsgo.log 2>&1; echo "tsgo rc=$? errors=$(grep -c 'error TS' $L/tsgo.log)"
  echo "== vitest session-token-store $(date)"
  nice npx vitest run src/runtime/session-token-store.test.ts --testTimeout=30000 > $L/vitest.log 2>&1; echo "vitest rc=$?"
  grep -E "Test Files|Tests " $L/vitest.log
fi

echo "== resolved config $(date)"
npx expo config --type introspect --json > $L/config-introspect.json 2>$L/config.err || { tail $L/config.err; echo "== done FAIL config"; exit 1; }
python3 - $L/config-introspect.json $DINOBOT_TF_BUNDLE_ID $VERSION $BUILD <<'PY' || { echo "== done FAIL resolved config (STOP)"; exit 1; }
import json, sys
c = json.load(open(sys.argv[1])); i = c.get("ios", {}); bid, version, build = sys.argv[2:5]
groups = i.get("entitlements", {}).get("com.apple.security.application-groups")
print("resolved ios:", i.get("bundleIdentifier"), c.get("name"), c.get("version"), i.get("buildNumber"), c["extra"].get("flavour"))
print("resolved app groups:", groups)
ok = (i.get("bundleIdentifier"), c.get("name"), c["extra"].get("flavour"), c.get("version"), str(i.get("buildNumber"))) == (bid, "DinoBot", "public", version, build)
sys.exit(0 if ok and groups == ["group." + bid] and "com.example" not in json.dumps(c) else 1)
PY

echo "== prebuild $(date)"
nice npx expo prebuild -p ios --clean --no-install > $L/prebuild.log 2>&1 || { tail -20 $L/prebuild.log; echo "== done FAIL prebuild"; exit 1; }
echo "== pod install $(date)"
(cd ios && nice pod install > $L/pods.log 2>&1) || { tail -20 $L/pods.log; echo "== done FAIL pods"; exit 1; }
# plugins/with-ios-pods-min-target.js: pods below the app's minimum are raised at pod install.
grep "\[dinobot\] pods deployment target" $L/pods.log || { echo "== done FAIL the Podfile did not raise the pods' deployment target"; exit 1; }

WS=$(ls -d ios/*.xcworkspace | head -1); S=$(basename $WS .xcworkspace)
echo "workspace: $WS"
V=$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" -c "Print :CFBundleVersion" ios/$S/Info.plist | tr '\n' ' ')
echo "app Info.plist: $V"; [[ $V == "$VERSION $BUILD " ]] || { echo "== done FAIL Info.plist version $V"; exit 1; }
grep -E "MARKETING_VERSION|CURRENT_PROJECT_VERSION|PRODUCT_BUNDLE_IDENTIFIER|IPHONEOS_DEPLOYMENT_TARGET" ios/$S.xcodeproj/project.pbxproj | sort | uniq -c
if grep -l "com.example.dinobot" ios/$S.xcodeproj/project.pbxproj ios/$S/Info.plist ios/$S/*.entitlements targets/*/*.entitlements 2>/dev/null; then
  echo "== done FAIL com.example.dinobot in the native project (STOP)"; exit 1
fi
for e in ios/$S/*.entitlements targets/live-activity/generated.entitlements; do
  grep -q "group.$DINOBOT_TF_BUNDLE_ID<" $e || { echo "== done FAIL app group missing in $e"; exit 1; }
done
echo "app group group.$DINOBOT_TF_BUNDLE_ID in both entitlements files"
B=targets/live-activity/BundledAvatars.swift
n=$(grep -cE '^    "[A-Za-z0-9._-]+": "iVBOR' $B); echo "bundled avatars in $B: $n"
[[ $n -gt 0 && $n -eq $(ls $PASEO_BUNDLED_AVATARS_DIR/*.png | wc -l) ]] || { echo "== done FAIL bundled avatars ($n)"; exit 1; }
echo "== done ok $(date)"
