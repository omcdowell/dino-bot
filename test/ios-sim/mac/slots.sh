#!/bin/bash
# Sim slots and the build lock for run-on-mac.sh (sourced; the functions only, nothing runs here).
#
# A run holds one slot for its whole length. Slot n has its own:
#   - lock      <root>/slots/<n>.lock   (shlock: a dead holder's lock is taken over, a live one never)
#   - tree      <root>/sim<n>           (node_modules kept between that slot's runs; the name has the
#                                        length of the old "tree", so the plugin paths the home screen
#                                        shows wrap the same; their text is masked in screens.json)
#   - port      IOS_SIM_PORT + 10*n     (the layer's daemon; default 6807, 6817, ...; never 6797, the
#                                        port of runners from before slots, which may still run)
#   - simulator dinobot-ios-sim-<n>     (cloned from dinobot-ios-sim-base, never the old runners' one)
# Up to IOS_SIM_MAX_PARALLEL slots (default SIM_MAX_DEFAULT) run at once.
#
# The shared build lock (.paseo-build.lock, also used by the TestFlight build scripts) is held only
# around prebuild + xcodebuild + copying the app into the per-commit app cache:
#   <root>/apps/<sha>-<flavour>/<Scheme>.app
# A second run of the same commit (a retry, a second worker) installs the cached app and never
# takes the build lock. IOS_SIM_APP_CACHE=0 ignores the cache (and still refreshes it).

# 3 since 13 Dec: three simslim-slimmed simulators running the layer at once peak at ~31 GB used of the
# Mac's 48 GB, as two stock ones did (2.6-2.9 GB per simulator after the layer, against 4.7-5.3 stock).
SIM_MAX_DEFAULT=3

# sim_max: the slot count in force (a positive integer).
sim_max() {
  local m=${IOS_SIM_MAX_PARALLEL:-$SIM_MAX_DEFAULT}
  case $m in ''|*[!0-9]*|0) m=$SIM_MAX_DEFAULT ;; esac
  echo "$m"
}

# sim_try_slot <root> <pid>: takes the first free slot for <pid>; prints its number, or returns 1.
sim_try_slot() {
  local root=$1 pid=$2 n max
  max=$(sim_max)
  mkdir -p "$root/slots"
  for ((n = 1; n <= max; n++)); do
    if shlock -f "$root/slots/$n.lock" -p "$pid"; then echo "$n"; return 0; fi
  done
  return 1
}

# sim_take_slot <root> <pid> <wait seconds>: as sim_try_slot, retrying every SIM_POLL (10) s up to
# <wait> s. Returns 1 when every slot stayed busy.
sim_take_slot() {
  local root=$1 pid=$2 wait=${3:-0} waited=0
  while :; do
    sim_try_slot "$root" "$pid" && return 0
    [ "$waited" -ge "$wait" ] && return 1
    sleep "${SIM_POLL:-10}"; waited=$((waited + ${SIM_POLL:-10}))
  done
}

# sim_release_slot <root> <n> <pid>: removes the slot's lock if <pid> still holds it.
sim_release_slot() {
  [ -n "$2" ] && [ "$(cat "$1/slots/$2.lock" 2>/dev/null)" = "$3" ] && rm -f "$1/slots/$2.lock"
  return 0
}

# sim_busy <root>: the holders of busy slots, "n:pid" each (a dead holder's lock is not busy).
sim_busy() {
  local f n p
  for f in "$1"/slots/*.lock; do
    [ -f "$f" ] || continue
    n=$(basename "$f" .lock); p=$(cat "$f" 2>/dev/null)
    [ -n "$p" ] && kill -0 "$p" 2>/dev/null && echo "$n:$p"
  done
}

sim_port() { echo $(( ${IOS_SIM_PORT:-6797} + 10 * $1 )); }
# Maestro's iOS driver port for the slot's hierarchy dumps (Maestro's own default, 22087, is shared by
# every simulator: two slots on it read each other's screens). 22100+n, clear of 22087.
sim_driver_port() { echo $(( ${IOS_SIM_DRIVER_PORT:-22100} + $1 )); }
sim_tree() { echo "$1/sim$2"; }
sim_name() { echo "dinobot-ios-sim-$1"; }
SIM_BASE_NAME=dinobot-ios-sim-base

# sim_app_dir <root> <sha> <flavour>: the per-commit app cache folder.
sim_app_dir() { echo "$1/apps/$2-$3"; }

# sim_cached_app <root> <sha> <flavour>: prints the cached .app of that commit, if any.
sim_cached_app() {
  local d app
  [ "${IOS_SIM_APP_CACHE:-1}" = 0 ] && return 1
  [ -n "$2" ] || return 1
  d=$(sim_app_dir "$1" "$2" "$3")
  app=$(cat "$d/app-name" 2>/dev/null) || return 1
  [ -n "$app" ] && [ -d "$d/$app" ] && [ -f "$d/$app/Info.plist" ] || return 1
  echo "$d/$app"
}

# sim_store_app <root> <sha> <flavour> <built .app>: copies a fresh build into the cache (a
# copy-on-write clone where the disk allows it) and prints the cached path. The folder is filled
# under a temporary name and renamed, so a reader sees a whole app or none.
sim_store_app() {
  local root=$1 sha=$2 flavour=$3 app=$4 d tmp name
  d=$(sim_app_dir "$root" "$sha" "$flavour"); tmp="$d.tmp.$$"; name=$(basename "$app")
  mkdir -p "$root/apps"; rm -rf "$tmp"; mkdir -p "$tmp"
  cp -cR "$app" "$tmp/$name" 2>/dev/null || cp -R "$app" "$tmp/$name" || { rm -rf "$tmp"; return 1; }
  echo "$name" > "$tmp/app-name"
  rm -rf "$d"; mv "$tmp" "$d" || { rm -rf "$tmp"; return 1; }
  ln -sfn "$(basename "$d")" "$root/apps/last-$flavour"
  echo "$d/$name"
}

# sim_last_app <root> <flavour>: the newest cached app of that flavour (IOS_SIM_REUSE_APP=1).
sim_last_app() {
  local d="$1/apps/last-$2" app
  app=$(cat "$d/app-name" 2>/dev/null) && [ -d "$d/$app" ] && echo "$(cd "$d" && pwd -P)/$app"
}

# sim_take_build_lock <lock> <pid> <wait seconds>: shlock with retries; 1 when still held.
sim_take_build_lock() {
  local lock=$1 pid=$2 wait=${3:-0} waited=0
  until shlock -f "$lock" -p "$pid"; do
    [ "$waited" -ge "$wait" ] && return 1
    sleep "${SIM_POLL:-10}"; waited=$((waited + ${SIM_POLL:-10}))
  done
}

# sim_build_lock_or_cache <root> <commit> <flavour> <lock> <pid> <wait>: waits for the build lock or for
# this commit's app to appear in the cache (another run building it), whichever is first. Prints
# "lock" (taken: build, then release) or the cached app's path; returns 1 if neither within <wait> s.
# Without the cache check a run whose app another run has just built would wait out a lock that a
# later (unrelated) build holds.
sim_build_lock_or_cache() {
  local root=$1 commit=$2 flavour=$3 lock=$4 pid=$5 wait=${6:-0} waited=0 app
  while :; do
    if shlock -f "$lock" -p "$pid"; then echo lock; return 0; fi
    if [ -n "$commit" ] && app=$(sim_cached_app "$root" "$commit" "$flavour"); then echo "$app"; return 0; fi
    [ "$waited" -ge "$wait" ] && return 1
    sleep "${SIM_POLL:-10}"; waited=$((waited + ${SIM_POLL:-10}))
  done
}

sim_release_build_lock() {
  [ "$(cat "$1" 2>/dev/null)" = "$2" ] && rm -f "$1"
  return 0
}

# simslim (https://github.com/mobai-app/simslim, Homebrew mobai-app/tap/simslim): disables the
# background daemons a simulator does not need (on 13 Dec, iOS 26.5: 267 processes and 3.7 GB idle
# stock, 138 and 2.1 GB slim). The overrides live in the device's launchd data: `simctl erase` keeps
# them, `simctl clone` does not (a clone starts stock). So a slot's simulator is slimmed once, while
# it is shut down, and checked after every boot. Profile: mac/simslim.json (IOS_SIM_SIMSLIM_PROFILE).
# IOS_SIM_SIMSLIM=0 leaves the simulator as it is; without simslim the run goes on stock, with a warning.
# The slot's marker <root>/slots/<n>.simslim holds "<udid> <profile checksum>" of the last slim.
# Undo on one simulator: simslim off <udid> --preserve-boot-state (and remove the marker).
SIM_SLIM_PROFILE_DEFAULT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/simslim.json"

# sim_simslim: the simslim binary (PATH, then Homebrew's), or 1 if it is off or not installed.
sim_simslim() {
  [ "${IOS_SIM_SIMSLIM:-1}" = 0 ] && return 1
  command -v simslim 2>/dev/null && return 0
  [ -x /opt/homebrew/bin/simslim ] && echo /opt/homebrew/bin/simslim && return 0
  return 1
}
sim_slim_profile() { echo "${IOS_SIM_SIMSLIM_PROFILE:-$SIM_SLIM_PROFILE_DEFAULT}"; }
sim_slim_mark() { echo "$1 $(cksum < "$(sim_slim_profile)" | tr -s ' ' '-')"; }

# sim_slim_shutdown <root> <slot> <udid>: slims a shut-down simulator unless the slot's marker says it
# already is (same udid, same profile). Prints the state for tools.json: off, missing, slim, slimmed,
# failed. Never fails the run.
sim_slim_shutdown() {
  local root=$1 slot=$2 udid=$3 bin prof mark
  if [ "${IOS_SIM_SIMSLIM:-1}" = 0 ]; then echo off; return 0; fi
  bin=$(sim_simslim) || { echo "warning: simslim not installed: the simulator runs stock (brew install mobai-app/tap/simslim, or IOS_SIM_SIMSLIM=0)" >&2; echo missing; return 0; }
  prof=$(sim_slim_profile)
  [ -f "$prof" ] || { echo "warning: simslim profile $prof not found: the simulator runs stock" >&2; echo missing; return 0; }
  mark=$(sim_slim_mark "$udid")
  if [ "$(cat "$root/slots/$slot.simslim" 2>/dev/null)" = "$mark" ]; then echo slim; return 0; fi
  mkdir -p "$root/slots"; rm -f "$root/slots/$slot.simslim"
  if "$bin" on "$udid" --profile "$prof" --preserve-boot-state >&2; then
    echo "$mark" > "$root/slots/$slot.simslim"; echo slimmed
  else
    echo "warning: simslim on $udid failed: the simulator runs stock" >&2; echo failed
  fi
  return 0
}

# sim_slim_verify <root> <slot> <udid>: on the booted simulator, checks the overrides against the
# profile (instant); on drift slims this boot with --no-reboot (about 12 s, also stored for the next
# boot). Prints: off, missing, verified, repaired, failed. Never fails the run.
sim_slim_verify() {
  local root=$1 slot=$2 udid=$3 bin prof
  if [ "${IOS_SIM_SIMSLIM:-1}" = 0 ]; then echo off; return 0; fi
  bin=$(sim_simslim) || { echo missing; return 0; }
  prof=$(sim_slim_profile); [ -f "$prof" ] || { echo missing; return 0; }
  if "$bin" verify "$udid" --profile "$prof" >/dev/null 2>&1; then echo verified; return 0; fi
  mkdir -p "$root/slots"; rm -f "$root/slots/$slot.simslim"
  if "$bin" on "$udid" --no-reboot --profile "$prof" >&2; then
    sim_slim_mark "$udid" > "$root/slots/$slot.simslim"; echo repaired
  else
    echo "warning: simslim could not slim $udid: it runs stock" >&2; echo failed
  fi
  return 0
}

# sim_measure <udid>: the booted simulator's memory footprint as simslim measures it (any slim state).
sim_measure() {
  local bin
  bin=$(command -v simslim 2>/dev/null || { [ -x /opt/homebrew/bin/simslim ] && echo /opt/homebrew/bin/simslim; }) || return 0
  "$bin" measure "$1" 2>/dev/null | tail -1 | sed 's/^[^:]*: //'
}
