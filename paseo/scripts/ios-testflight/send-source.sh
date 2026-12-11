#!/usr/bin/env bash
# send-source.sh <ref>: on the Linux host, put a fresh copy of <ref> (git archive, plus a COMMIT
# file) on the Mac at <DINOBOT_TF_HOME>/build-<N>/src, N = the ref's DINOBOT_IOS_BUILD. Refuses when
# that folder exists (a build always starts from a fresh tree; pass a new folder name with
# TF_RUN_NAME=build-<N>-2 to build the same number again). Prints the run folder.
# Env: IOS_TF_SSH (ssh host alias of the Mac, default "mac"), DINOBOT_TF_HOME on the Mac (env.sh).
set -euo pipefail
REF=${1:?usage: send-source.sh <commit|branch>}
HOST=${IOS_TF_SSH:-mac}
REPO=$(git rev-parse --show-toplevel)
SHA=$(git -C "$REPO" rev-parse --verify "$REF^{commit}")
BUILD=$(git -C "$REPO" show "$SHA:paseo/packages/app/dinobot-version.js" | sed -n 's/^const DINOBOT_IOS_BUILD = "\([0-9]*\)";/\1/p')
[ -n "$BUILD" ] || { echo "no DINOBOT_IOS_BUILD in $REF" >&2; exit 1; }
NAME=${TF_RUN_NAME:-build-$BUILD}
case $NAME in *[!A-Za-z0-9._-]*) echo "bad TF_RUN_NAME $NAME" >&2; exit 2 ;; esac
# shellcheck disable=SC2016 # expanded on the Mac
RUN=$(ssh "$HOST" 'source ~/Code/paseo-sim/env.sh >/dev/null 2>&1; [ -n "${DINOBOT_TF_HOME:-}" ] || exit 3; echo "$DINOBOT_TF_HOME/'"$NAME"'"') \
  || { echo "DINOBOT_TF_HOME is not set in the Mac's env.sh (README.md)" >&2; exit 1; }
# shellcheck disable=SC2029 # $RUN is meant to expand here
ssh "$HOST" "[ ! -e '$RUN/src' ] && mkdir -p '$RUN/src'" || { echo "$RUN/src exists on the Mac: use TF_RUN_NAME" >&2; exit 1; }
git -C "$REPO" archive --format=tar "$SHA" | ssh "$HOST" "tar -x -C '$RUN/src' && echo '$SHA $(git -C "$REPO" log -1 --format=%s "$SHA" | tr -d "'")' > '$RUN/src/COMMIT'"
echo "sent ${SHA:0:10} (build $BUILD) to $HOST:$RUN/src"
echo "$RUN"
