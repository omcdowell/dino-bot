#!/bin/zsh
# bg.sh <script> <log>: read two secret lines from stdin, then run <script> (sign.sh or upload.sh)
# under nohup in the background with those lines on its stdin, so a long archive survives the ssh
# session. The secrets stay in memory: never argv, never disk.
#   ssh mac 'zsh <run>/src/paseo/scripts/ios-testflight/bg.sh <run>/src/paseo/scripts/ios-testflight/sign.sh <run>/logs/sign.out' < <secrets>
IFS= read -r A; IFS= read -r B
[[ -n $A && -n $B && -n ${1:-} && -n ${2:-} ]] || { echo "usage: bg.sh <script> <log>, two lines on stdin"; exit 2; }
{ print -r -- "$A"; print -r -- "$B"; } | nohup zsh "$1" > "$2" 2>&1 &!
echo "bg started $!: $1 > $2"
unset A B
