# shellcheck shell=bash
# Sourced by test/e2e-*.sh: everything an e2e script starts stops when the script ends, however it
# ends. An EXIT trap alone is not enough (DT5, 21 Dec: test daemons ran on for weeks):
#   - SIGKILL (a worker's timeout, `timeout -s KILL`, the OOM killer) runs no trap at all;
#   - the install's daemon and herdr server run in sessions of their own (`--service none` starts
#     them detached), so killing the script's process group, or closing its pane, never reaches them;
#   - the supervisor and worker rename themselves ("Paseo Supervisor", "Paseo Daemon"), so
#     `pkill -f <temp HOME>` cannot match them.
# So: stop by recorded process group (pids.json, plus e2e_own for the script's own helpers), each
# checked to still be this run's (the group leader's command line names the temp HOME), from both
# the trap and a detached reaper that waits for the script's pid to go.
#
#   . "$HERE/test/e2e-owner.sh"
#   e2e_owner_init <temp HOME> <its pids.json> <cleanup function> <log file>
#   e2e_own <pid>...         also stop these (and their process groups if they lead one)
#   e2e_reap                 stop everything recorded now (the cleanup function calls it last)

_e2e_stat() { # <pid> -> "<state> <starttime>" (Linux), or nothing
  local s
  s=$(cat "/proc/$1/stat" 2>/dev/null) || return 1
  s=${s##*) }
  # shellcheck disable=SC2086
  set -- $s
  echo "$1 ${20}"
}

_e2e_alive() { # <pid> <starttime or empty>: the same process is still running (zombies count as gone)
  local st
  kill -0 "$1" 2>/dev/null || return 1
  st=$(_e2e_stat "$1") || return 0 # no /proc (macOS): kill -0 is all there is
  [ "${st%% *}" != Z ] || return 1
  [ -z "$2" ] || [ "${st#* }" = "$2" ]
}

# The process groups to stop: pids.json's (daemon, herdr: each leads its own) and e2e_own's.
_e2e_groups() {
  {
    [ -f "$E2E_OWNER_PIDS" ] && grep -oE '"[a-z]+": *[0-9]+' "$E2E_OWNER_PIDS" | grep -oE '[0-9]+$'
    [ -f "$E2E_OWNER_LIST" ] && cut -d' ' -f1 "$E2E_OWNER_LIST"
  } | sort -un
}

# A group is ours only if its leader still runs from this temp HOME (or was recorded by e2e_own
# with its start time): a recycled pid is never signalled.
_e2e_ours() {
  local pid=$1 rec
  rec=$(grep -E "^$pid( |$)" "$E2E_OWNER_LIST" 2>/dev/null | head -1)
  if [ -n "$rec" ]; then _e2e_alive "$pid" "${rec#* }"; return; fi
  [ -r "/proc/$pid/cmdline" ] || { kill -0 "$pid" 2>/dev/null; return; }
  tr '\0' ' ' <"/proc/$pid/cmdline" | grep -qF "$E2E_OWNER_HOME/"
}

e2e_reap() {
  local g targets=() i
  for g in $(_e2e_groups); do _e2e_ours "$g" && targets+=("$g"); done
  [ ${#targets[@]} -gt 0 ] || return 0
  echo "e2e-owner: stopping ${targets[*]} (and their process groups)" >>"$E2E_OWNER_LOG"
  for g in "${targets[@]}"; do kill -TERM -- "-$g" 2>/dev/null || kill -TERM "$g" 2>/dev/null; done
  for i in $(seq 1 50); do
    for g in "${targets[@]}"; do kill -0 -- "-$g" 2>/dev/null && break; g=; done
    [ -z "${g:-}" ] && return 0
    sleep 0.2
  done
  for g in "${targets[@]}"; do kill -KILL -- "-$g" 2>/dev/null || kill -KILL "$g" 2>/dev/null; done
  echo "e2e-owner: SIGKILLed ${targets[*]} after 10 s" >>"$E2E_OWNER_LOG"
}

e2e_own() {
  local p st
  for p in "$@"; do
    st=$(_e2e_stat "$p") && st=${st#* } || st=
    echo "$p $st" >>"$E2E_OWNER_LIST"
  done
}

e2e_owner_init() {
  E2E_OWNER_HOME=$1
  E2E_OWNER_PIDS=$2
  E2E_OWNER_LOG=$4
  E2E_OWNER_LIST=$(mktemp "${TMPDIR:-/tmp}/e2e-owner.XXXXXX")
  local owner=$$ ownst
  ownst=$(_e2e_stat "$owner") && ownst=${ownst#* } || ownst=
  # shellcheck disable=SC2064
  trap "$3" EXIT
  # INT, TERM and HUP end the script through the EXIT trap (bash runs no EXIT trap for a signal
  # it does not handle). 128+n is what the shell would have returned.
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  # The reaper: its own session, so a group SIGKILL or a closed pane that ends the script does
  # not end it. It waits for the script's pid to go, stops what is recorded, then exits.
  export E2E_OWNER_HOME E2E_OWNER_PIDS E2E_OWNER_LOG E2E_OWNER_LIST
  setsid bash -c "
    $(declare -f _e2e_stat _e2e_alive _e2e_groups _e2e_ours e2e_reap)
    while _e2e_alive $owner '$ownst'; do sleep 1; done
    e2e_reap
    rm -f \"\$E2E_OWNER_LIST\"
  " </dev/null >>"$E2E_OWNER_LOG" 2>&1 &
  E2E_REAPER=$!
}
