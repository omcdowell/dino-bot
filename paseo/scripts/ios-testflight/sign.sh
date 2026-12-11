#!/bin/zsh
# sign.sh (on the Mac, after prep.sh, same checkout): distribution-signed Release archive and an
# app-store-connect export (local only, no upload), then checks of the IPA. Needs the build lock.
#
# stdin: line 1 = the p12 password, line 2 = base64 of the distribution .p12. Nothing secret reaches
# argv or stays on disk: the p12 is re-wrapped under a random password inside a 700 temp dir and
# imported into a NEW temporary keychain (random password); the login keychain is not touched.
# Profiles: $DINOBOT_TF_HOME/<bundle id>.mobileprovision and <bundle id>.LiveActivity.mobileprovision.
# On exit: keychain search list restored, temp keychain deleted, the profiles this run added
# removed, temp dir removed.
set -u
source ${0:A:h}/common.zsh
TEAM=$DINOBOT_TF_TEAM_ID; BID=$DINOBOT_TF_BUNDLE_ID; WID=$BID.LiveActivity
IFS= read -r P12PASS; IFS= read -r P12B64
[[ -n $P12PASS && -n $P12B64 ]] || { echo "== done FAIL no secrets on stdin"; exit 2; }
export P12PASS
tf_require_lock

SEC=$(mktemp -d -t dinobot-tf); chmod 700 $SEC
KC=$SEC/dinobot-tf.keychain-db
KCPW=$(openssl rand -hex 24)
typeset -a OLD_KCS ADDED_PROFILES
OLD_KCS=("${(@f)$(security list-keychains -d user | sed -e 's/^ *"//' -e 's/"$//')}")
cleanup() {
  security list-keychains -d user -s "${OLD_KCS[@]}" >/dev/null 2>&1
  security delete-keychain "$KC" >/dev/null 2>&1
  for p in "${ADDED_PROFILES[@]}"; do rm -f "$p"; done
  rm -rf "$SEC"
  echo "== cleanup: search list $(security list-keychains -d user | tr -d ' \n')  keychain gone=$([[ -e $KC ]] && echo NO || echo yes)  profiles removed=${#ADDED_PROFILES[@]}"
}
trap cleanup EXIT

# --- keychain
security create-keychain -p "$KCPW" "$KC" || { echo "== done FAIL create keychain"; exit 1; }
security set-keychain-settings -t 7200 "$KC"
security unlock-keychain -p "$KCPW" "$KC"
print -r -- "$P12B64" | base64 -D > $SEC/in.p12
export TFPW=$(openssl rand -hex 16)
# Key and certs through separate pipes (no plain key on disk); the real password never reaches argv.
openssl pkcs12 -export -passout env:TFPW -out $SEC/re.p12 -certpbe PBE-SHA1-3DES -keypbe PBE-SHA1-3DES -macalg sha1 \
  -inkey <(openssl pkcs12 -in $SEC/in.p12 -passin env:P12PASS -nocerts -nodes 2>/dev/null) \
  -in <(openssl pkcs12 -in $SEC/in.p12 -passin env:P12PASS -nokeys 2>/dev/null) 2>$SEC/ossl.err \
  || head -3 $SEC/ossl.err
rm -f $SEC/in.p12; unset P12PASS P12B64
[[ -s $SEC/re.p12 ]] || { echo "== done FAIL p12 decode"; exit 1; }
security import $SEC/re.p12 -k "$KC" -P "$TFPW" -T /usr/bin/codesign -T /usr/bin/security >/dev/null || { echo "== done FAIL import"; exit 1; }
rm -f $SEC/re.p12; unset TFPW
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KCPW" "$KC" >/dev/null 2>&1 || { echo "== done FAIL partition list"; exit 1; }
security list-keychains -d user -s "$KC" "${OLD_KCS[@]}"
IDS=$(security find-identity -v -p codesigning "$KC")
echo "$IDS" | grep -q "Apple Distribution: .*($TEAM)" || { echo "== done FAIL no Apple Distribution identity of the team in the p12"; exit 1; }
echo "identity: Apple Distribution ($(echo "$IDS" | grep -c 'Apple Distribution') in the temp keychain)"

# --- profiles (names read from the files)
typeset -A PROFILE
for b in $BID $WID; do
  f=$TF_HOME/$b.mobileprovision
  [[ -r $f ]] || { echo "== done FAIL no profile $f"; exit 1; }
  PROFILE[$b]=$(security cms -D -i $f | plutil -extract Name raw -)
  uuid=$(security cms -D -i $f | plutil -extract UUID raw -)
  echo "profile $b: \"${PROFILE[$b]}\" expires $(security cms -D -i $f | plutil -extract ExpirationDate raw -)"
  for d in "$HOME/Library/MobileDevice/Provisioning Profiles" "$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"; do
    mkdir -p "$d"; dst="$d/$uuid.mobileprovision"
    if [[ ! -e $dst ]]; then cp $f "$dst"; ADDED_PROFILES+=("$dst"); fi
  done
done
echo "== profiles added: ${#ADDED_PROFILES[@]}"

# --- manual distribution signing for the app and the widget
cd $APP
WS=$(ls -d ios/*.xcworkspace | head -1); SCHEME=$(basename $WS .xcworkspace); PROJ=ios/$SCHEME.xcodeproj
tf_ruby -e '
require "xcodeproj"
p = Xcodeproj::Project.open(ARGV[0])
map = { ARGV[2] => ARGV[3], ARGV[4] => ARGV[5] }
n = 0
p.targets.each do |t|
  t.build_configurations.each do |c|
    bid = c.build_settings["PRODUCT_BUNDLE_IDENTIFIER"].to_s.delete(%q("))
    next unless map[bid]
    s = c.build_settings
    s["CODE_SIGN_STYLE"] = "Manual"; s["DEVELOPMENT_TEAM"] = ARGV[1]
    s["CODE_SIGN_IDENTITY"] = "Apple Distribution"; s["CODE_SIGN_IDENTITY[sdk=iphoneos*]"] = "Apple Distribution"
    s["PROVISIONING_PROFILE_SPECIFIER"] = map[bid]; s.delete("PROVISIONING_PROFILE")
    puts "signing #{t.name}/#{c.name}: #{bid}"; n += 1
  end
end
abort "expected 4 configs, got #{n}" unless n == 4
p.save' $PROJ $TEAM $BID "${PROFILE[$BID]}" $WID "${PROFILE[$WID]}" || { echo "== done FAIL pbxproj"; exit 1; }
V=$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" -c "Print :CFBundleVersion" ios/$SCHEME/Info.plist | tr '\n' ' ')
echo "app Info.plist: $V"; [[ $V == "$VERSION $BUILD " ]] || { echo "== done FAIL Info.plist version $V"; exit 1; }

# --- pods: none below the app's minimum (plugins/with-ios-pods-min-target.js does it at pod install)
MIN=$(node -p 'require(process.argv[1])["ios.deploymentTarget"] || ""' $APP/ios/Podfile.properties.json)
tf_ruby -e '
require "xcodeproj"
p = Xcodeproj::Project.open(ARGV[0]); min = Gem::Version.new(ARGV[1]); low = []
show = %w[SDWebImage ReachabilitySwift RNSVG RNCAsyncStorage]
p.targets.each do |t|
  vs = t.build_configurations.map { |c| c.build_settings["IPHONEOS_DEPLOYMENT_TARGET"] }.compact.uniq
  puts "pods target #{t.name}: IPHONEOS_DEPLOYMENT_TARGET #{vs.join(",")}" if show.include?(t.name)
  t.build_configurations.each do |c|
    v = c.build_settings["IPHONEOS_DEPLOYMENT_TARGET"]
    low << "#{t.name}/#{c.name} #{v}" if v && Gem::Version.new(v.to_s) < min
  end
end
abort "pods below #{min}: #{low.join(", ")}" unless low.empty?
puts "pods: none below the app minimum #{min}"' ios/Pods/Pods.xcodeproj "${MIN:-none}" | tee $L/pods-targets.txt
[[ ${pipestatus[1]} -eq 0 ]] || { echo "== done FAIL pods deployment target"; exit 1; }

# --- archive
ARCHIVE=$OUT/DinoBot.xcarchive; rm -rf $ARCHIVE $OUT/export
XCB=(xcodebuild -derivedDataPath $DD); [[ -x $HOME/Code/ship/xcodebuild-retry ]] && XCB=($HOME/Code/ship/xcodebuild-retry $DD $L/archive.log)
echo "== archive $SCHEME $(date)"
if [[ ${XCB[1]} == xcodebuild ]]; then
  nice "${XCB[@]}" archive -workspace $APP/$WS -scheme $SCHEME -configuration Release \
    -destination 'generic/platform=iOS' -archivePath $ARCHIVE OTHER_CODE_SIGN_FLAGS="--keychain $KC" > $L/archive.log 2>&1
else
  nice "${XCB[@]}" archive -workspace $APP/$WS -scheme $SCHEME -configuration Release \
    -destination 'generic/platform=iOS' -archivePath $ARCHIVE OTHER_CODE_SIGN_FLAGS="--keychain $KC"
fi
rc=$?
grep -E "\*\* ARCHIVE" $L/archive.log | tail -1
if [[ $rc -ne 0 ]]; then grep -E "error:|errSec" $L/archive.log | head -20; echo "== done FAIL archive $rc"; exit $rc; fi

# --- export (app-store-connect, manual signing, written locally; nothing is uploaded here)
cat > $OUT/ExportOptions.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>method</key><string>app-store-connect</string>
<key>destination</key><string>export</string>
<key>signingStyle</key><string>manual</string>
<key>teamID</key><string>$TEAM</string>
<key>signingCertificate</key><string>Apple Distribution</string>
<key>provisioningProfiles</key><dict>
<key>$BID</key><string>${PROFILE[$BID]}</string>
<key>$WID</key><string>${PROFILE[$WID]}</string>
</dict>
<key>uploadSymbols</key><true/>
<key>manageAppVersionAndBuildNumber</key><false/>
</dict></plist>
EOF
echo "== export $(date)"
xcodebuild -exportArchive -archivePath $ARCHIVE -exportPath $OUT/export -exportOptionsPlist $OUT/ExportOptions.plist > $L/export.log 2>&1
rc=$?
tail -3 $L/export.log
[[ $rc -eq 0 ]] || { grep -E "error" $L/export.log | head; echo "== done FAIL export $rc"; exit $rc; }
IPA=$OUT/export/DinoBot.ipa
ls -l $IPA; echo "ipa sha256 $(shasum -a 256 $IPA | cut -d' ' -f1)"

# --- checks of the IPA
VT=$(mktemp -d -t dinobot-tf-ipa)
fail() { rm -rf $VT; echo "== done FAIL $1"; exit 1; }
unzip -q $IPA -d $VT
PA=$VT/Payload/DinoBot.app
WX=$(ls -d $PA/PlugIns/*.appex | head -1)
# The embedded Expo config is the public flavour with production Expo push.
python3 - $PA/EXConstants.bundle/app.config $DINOBOT_TF_EAS_PROJECT_ID <<'PY' || fail "embedded config"
import json, sys
c = json.load(open(sys.argv[1])); x = c["extra"]
got = (c["name"], x["flavour"], x["push"]["transport"], x["push"]["apnsEnvironment"], x["eas"].get("projectId") == sys.argv[2], c["owner"], c["slug"], c["scheme"])
print("embedded config:", got)
sys.exit(0 if got == ("DinoBot", "public", "expo", "production", True, "dino-bot", "dino-bot", "dinobot") else 1)
PY
for p in $PA/Info.plist $WX/Info.plist; do
  v=$(/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" -c "Print :CFBundleShortVersionString" -c "Print :CFBundleVersion" $p | tr '\n' ' ')
  echo "ipa: $v"; [[ $v == "$BID $VERSION $BUILD " || $v == "$WID $VERSION $BUILD " ]] || fail "ipa version $v"
  dt=$(/usr/libexec/PlistBuddy -c "Print :DTXcode" -c "Print :DTXcodeBuild" -c "Print :DTSDKName" -c "Print :MinimumOSVersion" $p | tr "\n" " ")
  echo "ipa DT $(basename $(dirname $p)): DTXcode DTXcodeBuild DTSDKName MinimumOSVersion = $dt"
  [[ $dt == 27* && $dt == *iphoneos27* ]] || fail "not built with Xcode 27 / the iOS 27 SDK"
done
if grep -rl "com.example.dinobot" $VT >/dev/null 2>&1; then grep -rl "com.example.dinobot" $VT | head; fail "com.example.dinobot inside the ipa (STOP)"; fi
echo "ipa: no com.example.dinobot anywhere"
WB=$WX/$(/usr/libexec/PlistBuddy -c "Print :CFBundleExecutable" $WX/Info.plist)
na=$(ls $PASEO_BUNDLED_AVATARS_DIR/*.png | wc -l | tr -d ' '); nb=0
for f in $PASEO_BUNDLED_AVATARS_DIR/*.png; do base64 -i $f | tr -d '\n' | cut -c 1-200 > $VT/needle; grep -qF -f $VT/needle $WB && nb=$((nb+1)); done
echo "ipa: widget binary holds $nb of $na bundled avatars"; [[ $nb -gt 0 && $nb -eq $na ]] || fail "bundled avatars missing from the widget"
ng=0
for T in $PA $WX; do
  echo "ipa entitlements $(basename $T) (profile \"$(security cms -D -i $T/embedded.mobileprovision | plutil -extract Name raw -)\"):"
  codesign -d --entitlements :- $T 2>/dev/null | plutil -p - | grep -A2 -E "application-groups|aps-environment|get-task-allow|beta-reports" | grep -v "^--"
  codesign -d --entitlements :- $T 2>/dev/null | plutil -p - | grep -qx "    0 => \"group.$BID\"" && ng=$((ng+1))
done
echo "ipa: app group group.$BID in $ng of 2 targets"; [[ $ng -eq 2 ]] || fail "app group entitlement missing"
codesign --verify --deep --strict $PA && echo "codesign --verify --deep --strict: ok" || fail "codesign verify"
rm -rf $VT
echo "== done ok $(date)"
