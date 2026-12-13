#!/bin/bash
# iOS simulator layer, nightly on the Mac (launchd agent, see install-nightly.sh). Runs the layer on
# origin/next, only on mains power, into a dated folder; sends a one-line message only on failure.
# Not run (on battery, or the shared build lock held by another job): logged, no message, exit 0.
set -uo pipefail
ROOT=${IOS_SIM_ROOT:-$HOME/code/paseo-sim/ios-sim}
# shellcheck disable=SC1091
[ -f "$ROOT/nightly.env" ] && . "$ROOT/nightly.env"
: "${IOS_SIM_REPO:?IOS_SIM_REPO (a clone with an origin remote) is not set in nightly.env}"
DAY=$(date +%Y-%m-%d)
OUT="$ROOT/nightly/$DAY"
mkdir -p "$OUT"
exec >> "$OUT/nightly.log" 2>&1
echo "$(date -u +%FT%TZ) nightly start"

notify() {
  # One line, plain characters only, so it survives the ssh hop's quoting.
  local line
  line=$(printf '%s' "$1" | tr -c 'A-Za-z0-9 .,:;/_()=+%-' ' ' | cut -c1-300)
  if [ -n "${IOS_SIM_NOTIFY_SSH:-}" ] && [ -n "${IOS_SIM_NOTIFY_CMD:-}" ]; then
    ssh -o BatchMode=yes -o ConnectTimeout=20 "$IOS_SIM_NOTIFY_SSH" "$IOS_SIM_NOTIFY_CMD '$line'" || echo "notify failed"
  fi
  echo "notify: $line"
}

if ! pmset -g batt | head -1 | grep -q "AC Power"; then
  echo "on battery: skipped"; echo "ios-sim nightly SKIPPED: on battery" > "$OUT/summary.txt"; exit 0
fi

git -C "$IOS_SIM_REPO" fetch -q origin next || { notify "ios-sim nightly $DAY: git fetch failed; log $OUT/nightly.log"; exit 1; }
SHA=$(git -C "$IOS_SIM_REPO" rev-parse origin/next)
SRC="$ROOT/src/nightly-$DAY-${SHA:0:12}"
rm -rf "$SRC"; mkdir -p "$SRC"
git -C "$IOS_SIM_REPO" archive --format=tar "$SHA" | tar -x -C "$SRC" && echo "$SHA" > "$SRC/COMMIT"

bash "$SRC/test/ios-sim/mac/run-on-mac.sh" --src "$SRC" --out "$OUT"
rc=$?
case $rc in
  0) echo "pass" ;;
  75) echo "not run: $(head -1 "$OUT/summary.txt")" ;;
  *) notify "ios-sim nightly $DAY ${SHA:0:12} FAILED: $(head -1 "$OUT/summary.txt" | sed 's/^ios-sim FAILED[^:]*: //'); results $OUT" ;;
esac
# run-on-mac.sh removes the incoming tree on every exit (the failed run's tree stays in its slot's $ROOT/sim<n>
# until the next run) and prunes src/, results/ and the build DerivedData (prune.sh). Belt and braces:
rm -rf "$SRC"
# 30 days of nightly results.
find "$ROOT/nightly" -mindepth 1 -maxdepth 1 -type d -mtime +30 -exec rm -rf {} +
echo "$(date -u +%FT%TZ) nightly end ($rc)"
exit 0
