#!/bin/bash
# Removes the iOS simulator layer's nightly agent. Exactly:
#   1. launchctl bootout gui/<uid>/local.dinobot.ios-sim-nightly   (stops and unloads it)
#   2. rm ~/Library/LaunchAgents/local.dinobot.ios-sim-nightly.plist
#   3. rm $IOS_SIM_ROOT/bin/nightly.sh $IOS_SIM_ROOT/nightly.env
# Results ($IOS_SIM_ROOT/nightly/), baselines and the simulator are kept; delete them by hand if
# wanted: rm -rf $IOS_SIM_ROOT; xcrun simctl delete dinobot-ios-sim
set -uo pipefail
LABEL=local.dinobot.ios-sim-nightly
ROOT=${IOS_SIM_ROOT:-$HOME/code/paseo-sim/ios-sim}
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null && echo "unloaded $LABEL" || echo "$LABEL was not loaded"
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist" "$ROOT/bin/nightly.sh" "$ROOT/nightly.env"
launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 && { echo "still loaded" >&2; exit 1; }
echo "removed"
