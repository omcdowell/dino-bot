#!/usr/bin/env bash
# A second Paseo daemon beside an install, tied to whoever started it (docs/development.md).
#
#   scripts/lab-daemon.sh start <lab dir> <port>   start (or reuse) the lab daemon, print its pid
#   scripts/lab-daemon.sh stop <lab dir>           stop it
#   scripts/lab-daemon.sh status <lab dir>
#
# Everything it writes is under <lab dir>: PASEO_HOME=<lab>/paseo and DINOBOT_HOME=<lab>/dinobot,
# so the lab daemon never reads the install's bots, schedules or keys. It listens on 127.0.0.1 only.
# Extra settings (PASEO_WEB_UI_*, PASEO_BOTS_ROOT, ...) pass through from the caller's environment.
#
# Lifetime: the daemon gets PASEO_OWNER_PID=<owner> and stops itself within a second or two of
# the owner going, however it goes (a SIGKILLed worker, a closed pane). The owner is LAB_OWNER_PID
# if set, else the nearest ancestor that is not a non-interactive shell: for an agent's tool call
# (`bash -c ...`) that is the agent process, for a terminal pane it is the pane's shell.
set -euo pipefail
# The caller's shell may belong to the install's daemon: its secrets folder, password and address are not the lab's.
unset PASEO_SECRETS_DIR PASEO_PASSWORD PASEO_LISTEN

ROOT=$(cd "$(dirname "$0")/.." && pwd)
CMD=${1:-}
LAB=${2:-}
[ -n "$CMD" ] && [ -n "$LAB" ] || { sed -n '4,6p' "$0" | sed 's/^# *//' >&2; exit 2; }
mkdir -p "$LAB"
LAB=$(cd "$LAB" && pwd)

paseo() {
  local dist=$ROOT/paseo/packages/cli/dist/index.js
  if [ -n "${LAB_PASEO_CLI:-}" ]; then
    "$LAB_PASEO_CLI" "$@"
  elif [ -f "$dist" ]; then
    node "$dist" "$@"
  else
    (cd "$ROOT/paseo" && node --import tsx packages/cli/src/index.ts "$@")
  fi
}

# The process whose end should end the daemon (see the header).
owner_pid() {
  if [ -n "${LAB_OWNER_PID:-}" ]; then echo "$LAB_OWNER_PID"; return; fi
  local pid=$PPID args
  while [ "$pid" -gt 1 ] && [ -r "/proc/$pid/cmdline" ]; do
    args=$(tr '\0' ' ' <"/proc/$pid/cmdline")
    case "$args" in
      # A shell running a script or a -c string: it ends with the command, skip it.
      bash\ ?*|*/bash\ ?*|sh\ ?*|*/sh\ ?*|dash\ ?*|*/dash\ ?*|zsh\ ?*|*/zsh\ ?*|env\ *|*/env\ *|timeout\ *|*/timeout\ *) ;;
      *) echo "$pid"; return ;;
    esac
    # The parent pid, read after the last ")" (the command name may hold spaces).
    pid=$(sed 's/.*) //' "/proc/$pid/stat" 2>/dev/null | cut -d' ' -f2) || pid=1
  done
  echo "$PPID"
}

case $CMD in
  start)
    PORT=${3:?usage: lab-daemon.sh start <lab dir> <port>}
    owner=$(owner_pid)
    mkdir -p "$LAB/paseo" "$LAB/dinobot"
    # `daemon start` drops PASEO_LISTEN and the other setting variables (managed mode): the
    # address goes in the lab home's config.json. Relay off, loopback only.
    node -e '
      const fs = require("fs"), [file, listen] = process.argv.slice(1);
      const c = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { version: 1 };
      c.daemon = { ...c.daemon, listen, relay: { ...c.daemon?.relay, enabled: false } };
      fs.writeFileSync(file, JSON.stringify(c, null, 2) + "\n");
    ' "$LAB/paseo/config.json" "127.0.0.1:$PORT"
    # An install's commands always reach that install, whatever PASEO_HOME says. So the lab's agents get
    # their own, first on PATH, that reach the lab.
    mkdir -p "$LAB/bin"
    for c in bot-dm bot-room bot-worker; do
      printf '#!/bin/sh\nexport PASEO_HOME="%s" PASEO_CLI_DIST="${PASEO_CLI_DIST:-%s}"\nunset PASEO_HOST\nexec node "%s" "$@"\n' \
        "$LAB/paseo" "$ROOT/paseo/packages/cli/dist" "$ROOT/plugins/bots/bin/$c.mjs" >"$LAB/bin/$c"
      chmod +x "$LAB/bin/$c"
    done
    PATH=$LAB/bin:$PATH PASEO_BOTS_BOT_DM=$LAB/bin/bot-dm \
      PASEO_HOME=$LAB/paseo DINOBOT_HOME=$LAB/dinobot PASEO_OWNER_PID=$owner \
      paseo daemon start --home "$LAB/paseo" --timeout "${LAB_TIMEOUT:-120}"
    echo "tied to owner pid $owner ($(tr '\0' ' ' <"/proc/$owner/cmdline" 2>/dev/null | cut -c1-60 || echo '?')): it stops when that process ends"
    ;;
  stop) paseo daemon stop --home "$LAB/paseo" ;;
  status) paseo daemon status --home "$LAB/paseo" ;;
  *) echo "unknown command: $CMD (start, stop, status)" >&2; exit 2 ;;
esac
