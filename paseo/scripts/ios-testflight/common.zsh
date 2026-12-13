# Sourced by prep.sh, sign.sh and upload.sh (zsh, on the Mac). Sets the paths of this build and the
# public-flavour environment, and checks power and Xcode. No secrets here.
#
# Layout: the scripts run from the checkout they build, <run>/src (send-source.sh puts it there):
#   <run>/src      the repo at one commit (git archive), with a COMMIT file
#   <run>/logs     every step's log
#   <run>/out      DinoBot.xcarchive, ExportOptions.plist, export/DinoBot.ipa
#   $TF_SIM/dd/dinobot-tf-<build>   DerivedData (pruned with the others by test/ios-sim/mac/prune.sh)
#
# Machine values come from $TF_SIM/env.sh (never from git): see README.md for the list.

TF_SIM=${TF_SIM:-$HOME/Code/paseo-sim}
[[ -r $TF_SIM/env.sh ]] || { echo "== done FAIL no $TF_SIM/env.sh"; exit 1; }
# env.sh: PATH, and the charger guard. On battery the guard runs `exit 75`, which would end this
# script silently when sourced, so try it in a subshell first and say why.
( source $TF_SIM/env.sh >/dev/null 2>&1 ) || { echo "== done FAIL on battery (env.sh charger guard): not building"; exit 75; }
source $TF_SIM/env.sh >/dev/null 2>&1 || exit 75
pmset -g batt 2>/dev/null | head -1 | grep -q "AC Power" || { echo "== done FAIL on battery: not building"; exit 75; }

for v in DINOBOT_TF_TEAM_ID DINOBOT_TF_BUNDLE_ID DINOBOT_TF_EAS_PROJECT_ID DINOBOT_TF_HOME; do
  [[ -n ${(P)v:-} ]] || { echo "== done FAIL $v is not set in $TF_SIM/env.sh (README.md)"; exit 1; }
done
TF_HOME=$DINOBOT_TF_HOME                          # profiles, avatars, runs
TF_SCRIPTS=${0:A:h}
REPO=${TF_SCRIPTS:h:h:h}                          # <run>/src
ROOT=$REPO/paseo; APP=$ROOT/packages/app
RUN=${REPO:h}; L=$RUN/logs; OUT=$RUN/out
LOCK=${DINOBOT_TF_LOCK:-$TF_SIM/.paseo-build.lock}
[[ -f $APP/dinobot-version.js ]] || { echo "== done FAIL $APP/dinobot-version.js not found (run from a checkout)"; exit 1; }
VERSION=$(node -p 'require(process.argv[1]).DINOBOT_VERSION' $APP/dinobot-version.js)
BUILD=$(node -p 'require(process.argv[1]).DINOBOT_IOS_BUILD' $APP/dinobot-version.js)
[[ $BUILD == <-> && -n $VERSION ]] || { echo "== done FAIL build number from dinobot-version.js: '$BUILD'"; exit 1; }
DD=$TF_SIM/dd/dinobot-tf-$BUILD
mkdir -p $L $OUT
echo "build: $VERSION ($BUILD) from $(cat $REPO/COMMIT 2>/dev/null || echo 'no COMMIT file')"

# The public flavour, distribution signing and production push. The Xcode build phases run
# `expo config` again, so the archive needs these as much as prebuild does.
export PASEO_FLAVOUR=public APP_VARIANT=production PASEO_APNS_ENVIRONMENT=production PASEO_APP_GROUP=1
export PASEO_BUNDLE_ID=$DINOBOT_TF_BUNDLE_ID PASEO_WIDGET_BUNDLE_ID=$DINOBOT_TF_BUNDLE_ID.LiveActivity
export PASEO_APPLE_TEAM_ID=$DINOBOT_TF_TEAM_ID PASEO_EAS_PROJECT_ID=$DINOBOT_TF_EAS_PROJECT_ID
# The bots' avatars built into the widget (scripts/apply-flavour.mjs; never in git).
export PASEO_BUNDLED_AVATARS_DIR=${DINOBOT_TF_AVATARS_DIR:-$TF_HOME/avatars-96}
unset PASEO_PUSH_TRANSPORT PASEO_EAS_OWNER
# Over-the-air JS updates (R18, ota-config.js), from build 24: the public certificate that
# update manifests must be signed with (its private key is never on this machine). Unset or
# PASEO_OTA_CERT= (empty) builds without OTA.
export PASEO_OTA_CERT=${PASEO_OTA_CERT-$APP/certs/ota-certificate.pem}
[[ -z $PASEO_OTA_CERT || -f $PASEO_OTA_CERT ]] || { echo "== done FAIL PASEO_OTA_CERT $PASEO_OTA_CERT not found"; exit 1; }

# Xcode 27 only (App Store Connect wants the iOS 27 SDK). DEVELOPER_DIR, never xcode-select.
export DEVELOPER_DIR=${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}
xcodebuild -version 2>/dev/null | head -1 | grep -q "^Xcode 27" || { echo "== done FAIL not Xcode 27 ($DEVELOPER_DIR)"; exit 1; }
echo "xcode: $(xcodebuild -version | tr '\n' ' ')"

# The build lock (shared with the simulator layer and other builds) must be held by lock.sh's holder.
tf_require_lock() {
  local hp; hp=$(cat $LOCK.holder 2>/dev/null)
  [[ -n $hp && "$(cat $LOCK 2>/dev/null)" == "$hp" ]] && kill -0 $hp 2>/dev/null \
    || { echo "== done FAIL the build lock is not held by lock.sh (run: lock.sh take)"; exit 75; }
  echo "lock: held by holder $hp"
}

# xcodeproj (the gem CocoaPods ships) for the project edits.
tf_ruby() { GEM_HOME=${DINOBOT_TF_GEM_HOME:-/opt/homebrew/opt/cocoapods/libexec} ruby "$@"; }
