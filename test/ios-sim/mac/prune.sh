#!/bin/bash
# Disk pruning for the iOS simulator layer's work folder on the Mac. run-on-mac.sh calls it at the end
# of every run (with --dd only while it holds the build lock for a moment); nightly.sh the same way.
#
#   prune.sh --root <IOS_SIM_ROOT> [--dd <dir>] [--except <path>] [--dry-run]
#
# What it removes (newest first by modification time; the newest ones always stay):
#   <root>/src/*      incoming trees (git archive copies). A run copies its tree into <root>/tree and
#                     removes its own copy on exit, so these are only leftovers (a killed run, an old
#                     runner). Keeps the newest IOS_SIM_KEEP_SRC (3) and anything younger than
#                     IOS_SIM_SRC_GRACE_MIN minutes (720: a run's tree waiting for the build lock).
#   <root>/results/*  run results. Keeps the newest IOS_SIM_KEEP_RESULTS (20), the newest passing run
#                     (exit 0), and a run with no exit file younger than the grace (still running).
#                     Releases keep their own copy of the gate's results on the host (ios-sim-gate.sh).
#   <root>/apps/*     the per-commit app cache (mac/slots.sh). Keeps the newest IOS_SIM_KEEP_APPS (4)
#                     and the one apps/last-<flavour> points to; half-copied *.tmp.* older than the grace.
#   <root>/xctest-runner/*  Maestro's XCTest runner unpacked once per driver jar (lib/xcuitest-client.mjs).
#                     Keeps the newest IOS_SIM_KEEP_RUNNERS (2); half-unpacked *.tmp-* older than the grace.
#   <dd>/dinobot-*    Xcode DerivedData folders of the TestFlight build scripts (one per build). Keeps
#                     the newest IOS_SIM_KEEP_DD (3). Nothing else in <dd> is touched.
# Never touched: <root>/tree, sim<n>, slots, sent and sent.lock (run.sh's upload base), derived-data*, baselines*, bin, nightly, and <except>.
set -uo pipefail

ROOT="" DD="" EXCEPT="" DRY=""
while [ $# -gt 0 ]; do
  case "$1" in
    --root) ROOT=$2; shift 2 ;;
    --dd) DD=$2; shift 2 ;;
    --except) EXCEPT=$2; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    *) echo "prune: unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -n "$ROOT" ] || { echo "usage: prune.sh --root <dir> [--dd <dir>] [--except <path>] [--dry-run]" >&2; exit 2; }
KEEP_SRC=${IOS_SIM_KEEP_SRC:-3}
KEEP_RESULTS=${IOS_SIM_KEEP_RESULTS:-20}
KEEP_DD=${IOS_SIM_KEEP_DD:-3}
KEEP_APPS=${IOS_SIM_KEEP_APPS:-4}
KEEP_RUNNERS=${IOS_SIM_KEEP_RUNNERS:-2}
GRACE=${IOS_SIM_SRC_GRACE_MIN:-720}

remove() {
  [ -n "$EXCEPT" ] && [ "$1" = "$EXCEPT" ] && return
  echo "prune: $1"
  [ -n "$DRY" ] || rm -rf "$1"
}
young() { [ -n "$(find "$1" -maxdepth 0 -mmin "-$GRACE" 2>/dev/null)" ]; }
# Directories directly in $1 matching $2, newest first (plain names: stamps and dinobot-*).
newest() { ls -dt "$1"/$2 2>/dev/null | while read -r d; do [ -d "$d" ] && echo "$d"; done; }

if [ -d "$ROOT/src" ]; then
  n=0
  newest "$ROOT/src" '*' | while read -r d; do
    n=$((n + 1))
    [ "$n" -le "$KEEP_SRC" ] && continue
    young "$d" && continue
    remove "$d"
  done
fi

if [ -d "$ROOT/results" ]; then
  PASS=$(newest "$ROOT/results" '*' | while read -r d; do [ "$(cat "$d/exit" 2>/dev/null)" = 0 ] && { echo "$d"; break; }; done)
  n=0
  newest "$ROOT/results" '*' | while read -r d; do
    n=$((n + 1))
    [ "$n" -le "$KEEP_RESULTS" ] && continue
    [ "$d" = "$PASS" ] && continue
    [ ! -f "$d/exit" ] && young "$d" && continue
    remove "$d"
  done
fi

if [ -d "$ROOT/apps" ]; then
  LAST=$(for l in "$ROOT"/apps/last-*; do [ -L "$l" ] && readlink "$l"; done)
  n=0
  newest "$ROOT/apps" '*' | while read -r d; do
    case $(basename "$d") in
      *.tmp.*) young "$d" || remove "$d"; continue ;;
    esac
    [ -L "$d" ] && continue
    n=$((n + 1))
    [ "$n" -le "$KEEP_APPS" ] && continue
    printf '%s\n' "$LAST" | grep -qxF "$(basename "$d")" && continue
    remove "$d"
  done
fi

if [ -d "$ROOT/xctest-runner" ]; then
  n=0
  newest "$ROOT/xctest-runner" '*' | while read -r d; do
    case $(basename "$d") in
      *.tmp-*) young "$d" || remove "$d"; continue ;;
    esac
    n=$((n + 1))
    [ "$n" -le "$KEEP_RUNNERS" ] && continue
    remove "$d"
  done
fi

if [ -n "$DD" ] && [ -d "$DD" ]; then
  n=0
  newest "$DD" 'dinobot-*' | while read -r d; do
    n=$((n + 1))
    [ "$n" -le "$KEEP_DD" ] && continue
    remove "$d"
  done
fi
exit 0
