#!/bin/bash
# iOS simulator layer: one command from the Linux host. Sends a commit's tree to the Mac over ssh,
# builds a simulator app there, runs the journeys and checks, and copies the results back.
#
#   test/ios-sim/run.sh [--ref <commit|branch>] [--update-baselines] [--only J2,J3,J4,steer-order,phone-store,mermaid]
#                       [--results <dir>] [--repo <git repo>]
#
# --repo: the repository holding the commit (default: the one this script is in), so a caller can run
# a commit's copy straight from git: bash <(git -C <repo> show <sha>:test/ios-sim/run.sh) --repo <repo> --ref <sha>
# Default ref: origin/next. Exit codes: 0 pass, 1 fail, 75 not run (Mac on battery or its build lock
# held; nothing was built), 2 usage or connection problem.
# Settings: IOS_SIM_SSH (ssh host alias of the Mac, default "mac"), IOS_SIM_ROOT (work folder on the
# Mac, default ~/code/paseo-sim/ios-sim there), IOS_SIM_RESULTS (where results land here, default
# ./ios-sim-results). These Mac-side settings are passed on when set here: IOS_SIM_LOCK_WAIT (seconds
# to wait for the build lock, default 0), IOS_SIM_MAESTRO, IOS_SIM_DEVICE, IOS_SIM_PORT,
# IOS_SIM_BASELINES, IOS_SIM_LOCK, IOS_SIM_REUSE_APP=1 (reuse the last built app),
# IOS_SIM_FLAVOUR (default own).
# Used by release-next.sh before a release; the Mac's nightly agent runs mac/nightly.sh instead.
set -uo pipefail

REF=origin/next UPDATE="" ONLY="" RESULTS=${IOS_SIM_RESULTS:-$PWD/ios-sim-results} REPO=""
while [ $# -gt 0 ]; do
  case "$1" in
    --ref|--commit) REF=$2; shift 2 ;;
    --update-baselines) UPDATE=--update-baselines; shift ;;
    --only) ONLY=$2; shift 2 ;;
    --results) RESULTS=$2; shift 2 ;;
    --repo) REPO=$2; shift 2 ;;
    -h|--help) sed -n '2,19p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
HOST=${IOS_SIM_SSH:-mac}
[ -n "$REPO" ] || REPO=$(git -C "$(dirname "$0")" rev-parse --show-toplevel) || exit 2
SHA=$(git -C "$REPO" rev-parse --verify "$REF^{commit}") || { echo "unknown ref: $REF" >&2; exit 2; }
STAMP=$(date -u +%Y%m%dT%H%M%SZ)-${SHA:0:12}
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=30 "$HOST")

echo "ios-sim: $REF = ${SHA:0:12} on $HOST"
"${SSH[@]}" true || { echo "cannot reach $HOST over ssh" >&2; exit 2; }
# The Mac-side root, expanded there.
ROOT=$("${SSH[@]}" 'echo "${IOS_SIM_ROOT:-$HOME/code/paseo-sim/ios-sim}"') || exit 2
SRC="$ROOT/src/$STAMP"
OUT="$ROOT/results/$STAMP"

# The tree at that commit, as git archive makes it (no working-tree changes, no .git).
git -C "$REPO" archive --format=tar "$SHA" | "${SSH[@]}" "mkdir -p '$SRC' && tar -x -C '$SRC' && echo $SHA > '$SRC/COMMIT'" \
  || { echo "could not send the tree" >&2; exit 2; }

# Mac-side settings set here go along (IOS_SIM_LOCK_WAIT, IOS_SIM_MAESTRO, IOS_SIM_DEVICE, ...).
FWD=""
for v in IOS_SIM_LOCK IOS_SIM_LOCK_WAIT IOS_SIM_MAESTRO IOS_SIM_DEVICE IOS_SIM_PORT IOS_SIM_BASELINES IOS_SIM_REUSE_APP IOS_SIM_FLAVOUR; do
  [ -n "${!v:-}" ] && FWD+="$v=$(printf '%q' "${!v}") "
done
# The run is detached on the Mac (a dropped ssh session must not kill a 30-minute build), then
# followed here: its log is shown as it grows, and its exit code is read from <out>/exit.
"${SSH[@]}" "mkdir -p '$OUT' && cd '$OUT' && nohup env ${FWD}bash -l '$SRC/test/ios-sim/mac/run-on-mac.sh' --src '$SRC' --out '$OUT' $UPDATE ${ONLY:+--only '$ONLY'} > '$OUT/console.log' 2>&1 < /dev/null & echo started" \
  || { echo "could not start the run" >&2; exit 2; }
# The poll must exit 0 while the run is still going: a non-zero exit counts as a lost Mac.
# shellcheck disable=SC2016
FOLLOW='n=$(wc -l < console.log 2>/dev/null | tr -d " "); n=${n:-0}; tail -n +$((SEEN + 1)) console.log 2>/dev/null; echo "@@seen $n"; if [ -f exit ]; then echo "@@exit $(cat exit)"; fi'
SEEN=0 rc="" lost=0
while [ -z "$rc" ]; do
  if out=$("${SSH[@]}" "cd '$OUT' && SEEN=$SEEN; $FOLLOW" 2>/dev/null); then
    lost=0
    printf '%s\n' "$out" | grep -v '^@@' | grep -v '^$'
    SEEN=$(printf '%s\n' "$out" | sed -n 's/^@@seen //p')
    rc=$(printf '%s\n' "$out" | sed -n 's/^@@exit //p')
  else
    lost=$((lost + 1))
    echo "(Mac unreachable, retrying: $lost)"
    [ "$lost" -ge 120 ] && { echo "lost the Mac for an hour; the run may still finish there: $OUT" >&2; exit 2; }
  fi
  [ -n "$rc" ] || sleep 30
done

mkdir -p "$RESULTS/$STAMP"
"${SSH[@]}" "COPYFILE_DISABLE=1 tar -C '$OUT' -c --exclude work ." | tar -x -C "$RESULTS/$STAMP" 2>/dev/null
# The Mac side removes the sent tree when the run ends, pass or fail (the last run's tree stays at
# $ROOT/tree there, to reproduce a failure), and keeps the newest results (mac/prune.sh). This is a
# no-op then; it covers a runner from before that change.
"${SSH[@]}" "rm -rf '$SRC'" 2>/dev/null
echo "results: $RESULTS/$STAMP"
head -1 "$RESULTS/$STAMP/summary.txt" 2>/dev/null
exit $rc
