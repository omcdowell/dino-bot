#!/bin/zsh
# upload.sh (on the Mac, after sign.sh, same checkout): validate, then upload <run>/out/export/DinoBot.ipa
# to App Store Connect with altool.
# stdin: line 1 = Apple ID, line 2 = app-specific password (in the environment only, never argv;
# the Apple ID is masked in the output).
#   VALIDATE_ONLY=1  validate and stop     SKIP_VALIDATE=1  upload without validating first
set -u
source ${0:A:h}/common.zsh
IFS= read -r TFID; IFS= read -r TFASP; export TFASP
[[ -n $TFID && -n $TFASP ]] || { echo "== done FAIL no credentials on stdin"; exit 2; }
IPA=$OUT/export/DinoBot.ipa
[[ -f $IPA ]] || { echo "== done FAIL no $IPA (run sign.sh first)"; exit 1; }
v=$(unzip -p $IPA Payload/DinoBot.app/Info.plist | plutil -extract CFBundleVersion raw -)
[[ $v == "$BUILD" ]] || { echo "== done FAIL the ipa is build $v, the checkout says $BUILD"; exit 1; }
mask() { sed -e "s/$TFID/<apple-id>/g"; }
if [[ -z ${SKIP_VALIDATE:-} ]]; then
  echo "== validate $(date -u +%FT%TZ)"
  xcrun altool --validate-app -f $IPA -t ios -u "$TFID" -p @env:TFASP 2>&1 | mask | grep -vE "^\s*$" | tail -12
  [[ ${pipestatus[1]} -eq 0 ]] || { echo "== done FAIL validate"; exit 1; }
fi
[[ -n ${VALIDATE_ONLY:-} ]] && { echo "== done ok (validate only)"; exit 0; }
echo "== upload $VERSION ($BUILD) $(date -u +%FT%TZ)"
xcrun altool --upload-app -f $IPA -t ios -u "$TFID" -p @env:TFASP 2>&1 | mask | grep -vE "^\s*$" | tail -20
rc=${pipestatus[1]}
[[ $rc -eq 0 ]] && echo "== done ok upload $(date -u +%FT%TZ)" || { echo "== done FAIL upload rc=$rc"; exit $rc; }
