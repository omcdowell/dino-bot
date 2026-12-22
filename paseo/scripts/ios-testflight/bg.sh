#!/bin/zsh
# bg.sh <script> <log>: run <script> (sign.sh or upload.sh) under nohup in the background, so a long
# archive or upload survives the ssh session. sign.sh needs two secret lines (p12 password, base64 p12):
# bg.sh reads them from its stdin and passes them on in memory, never argv, never disk. upload.sh
# takes no secrets (it signs in with the App Store Connect API key): give it no stdin (< /dev/null).
#   ssh mac 'zsh <run>/src/paseo/scripts/ios-testflight/bg.sh <run>/src/paseo/scripts/ios-testflight/sign.sh <run>/logs/sign.out' < <secrets>
#   ssh mac 'zsh <run>/src/paseo/scripts/ios-testflight/bg.sh <run>/src/paseo/scripts/ios-testflight/upload.sh <run>/logs/upload.out' < /dev/null
IFS= read -r A; IFS= read -r B
[[ -n ${1:-} && -n ${2:-} ]] || { echo "usage: bg.sh <script> <log>, with two secret lines on stdin for sign.sh"; exit 2; }
if [[ -z $A && -z $B ]]; then
  nohup zsh "$1" < /dev/null > "$2" 2>&1 &!
else
  [[ -n $A && -n $B ]] || { echo "bg.sh: one secret line on stdin, two needed"; exit 2; }
  { print -r -- "$A"; print -r -- "$B"; } | nohup zsh "$1" > "$2" 2>&1 &!
fi
echo "bg started $!: $1 > $2"
unset A B
