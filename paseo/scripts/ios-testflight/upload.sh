#!/bin/zsh
# upload.sh [--validate-only] (on the Mac, after sign.sh, same checkout): validate, then upload
# <run>/out/export/DinoBot.ipa to App Store Connect with altool.
# Signs in with the App Store Connect API key (the one asc.mjs uses): key_id, issuer_id and p8_path
# from ~/.config/codesigning/config.json. No stdin, no password; the key id is masked in the output.
#   --validate-only (or VALIDATE_ONLY=1)  validate and stop     SKIP_VALIDATE=1  upload without validating first
set -u
VALIDATE_ONLY=${VALIDATE_ONLY:-}
for a in "$@"; do
  case $a in
    --validate-only) VALIDATE_ONLY=1 ;;
    *) echo "usage: upload.sh [--validate-only]"; echo "== done FAIL unknown argument $a"; exit 2 ;;
  esac
done
source ${0:A:h}/common.zsh
CFG=$HOME/.config/codesigning/config.json
[[ -r $CFG ]] || { echo "== done FAIL no $CFG (the App Store Connect API key)"; exit 1; }
KEY_ID=$(jq -r '.key_id // empty' $CFG); ISSUER=$(jq -r '.issuer_id // empty' $CFG)
P8=$(jq -r '.p8_path // empty' $CFG); P8=${P8/#\~/$HOME}
[[ -n $KEY_ID && -n $ISSUER && -n $P8 ]] || { echo "== done FAIL key_id, issuer_id or p8_path missing in $CFG"; exit 1; }
[[ -r $P8 ]] || { echo "== done FAIL the p8 file from $CFG is not readable"; exit 1; }
IPA=$OUT/export/DinoBot.ipa
[[ -f $IPA ]] || { echo "== done FAIL no $IPA (run sign.sh first)"; exit 1; }
v=$(unzip -p $IPA Payload/DinoBot.app/Info.plist | plutil -extract CFBundleVersion raw -)
[[ $v == "$BUILD" ]] || { echo "== done FAIL the ipa is build $v, the checkout says $BUILD"; exit 1; }
AUTH=(--apiKey "$KEY_ID" --apiIssuer "$ISSUER" --p8-file-path "$P8")
mask() { sed -e "s/$KEY_ID/<key-id>/g"; }
echo "auth: App Store Connect API key <key-id> ($CFG)"
if [[ -z ${SKIP_VALIDATE:-} ]]; then
  echo "== validate $(date -u +%FT%TZ)"
  xcrun altool --validate-app -f $IPA -t ios $AUTH 2>&1 | mask | grep -vE "^\s*$" | tail -12
  [[ ${pipestatus[1]} -eq 0 ]] || { echo "== done FAIL validate"; exit 1; }
fi
[[ -n $VALIDATE_ONLY ]] && { echo "== done ok (validate only)"; exit 0; }
echo "== upload $VERSION ($BUILD) $(date -u +%FT%TZ)"
xcrun altool --upload-app -f $IPA -t ios $AUTH 2>&1 | mask | grep -vE "^\s*$" | tail -20
rc=${pipestatus[1]}
[[ $rc -eq 0 ]] && echo "== done ok upload $(date -u +%FT%TZ)" || { echo "== done FAIL upload rc=$rc"; exit $rc; }
