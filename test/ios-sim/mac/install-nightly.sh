#!/bin/bash
# Installs the iOS simulator layer's nightly launchd agent for the current Mac user.
#
#   install-nightly.sh --repo <clone with origin> [--hour 3] [--notify-ssh <host> --notify-cmd '<command prefix>']
#
# --notify-cmd is run on --notify-ssh with the one-line message appended in single quotes, e.g. a
# messaging command that takes the text as its last argument. Writes:
#   ~/Library/LaunchAgents/<LABEL>.plist, $IOS_SIM_ROOT/bin/nightly.sh, $IOS_SIM_ROOT/nightly.env
# Remove with uninstall-nightly.sh (same folder), which says exactly what it removes.
set -euo pipefail
LABEL=local.dinobot.ios-sim-nightly
ROOT=${IOS_SIM_ROOT:-$HOME/code/paseo-sim/ios-sim}
REPO="" HOUR=3 NSSH="" NCMD=""
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPO=$2; shift 2 ;;
    --hour) HOUR=$2; shift 2 ;;
    --notify-ssh) NSSH=$2; shift 2 ;;
    --notify-cmd) NCMD=$2; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -n "$REPO" ] && git -C "$REPO" remote get-url origin >/dev/null || { echo "--repo must be a git clone with an origin remote" >&2; exit 2; }
HERE=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$ROOT/bin" "$ROOT/nightly" "$HOME/Library/LaunchAgents"
install -m 755 "$HERE/nightly.sh" "$ROOT/bin/nightly.sh"
{
  printf 'IOS_SIM_REPO=%q\n' "$(cd "$REPO" && pwd)"
  printf 'IOS_SIM_NOTIFY_SSH=%q\n' "$NSSH"
  printf 'IOS_SIM_NOTIFY_CMD=%q\n' "$NCMD"
} > "$ROOT/nightly.env"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>-l</string><string>$ROOT/bin/nightly.sh</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>IOS_SIM_ROOT</key><string>$ROOT</string></dict>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>$HOUR</integer><key>Minute</key><integer>17</integer></dict>
  <key>LowPriorityIO</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$ROOT/nightly/launchd.log</string>
  <key>StandardErrorPath</key><string>$ROOT/nightly/launchd.log</string>
</dict>
</plist>
PL
plutil -lint "$PLIST"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "installed $LABEL: daily at $HOUR:17 (missed runs start on wake), results in $ROOT/nightly/<date>"
echo "remove: bash $HERE/uninstall-nightly.sh"
