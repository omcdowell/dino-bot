#!/bin/zsh
# lock.sh take|release|status: the Mac's shared build lock ($TF_SIM/.paseo-build.lock, shlock),
# held by a sleep process for the whole build (prep, sign) so no other build or simulator run
# changes the Mac's Xcode state in between. A live holder is never broken: take exits 75.
# The holder's pid is kept in <lock>.holder; release only ever removes our own lock.
# Only take reads env.sh: its charger guard runs `exit 75` on battery, and release must still work
# then (a build stopped by the guard would otherwise leave the lock held for 12 h).
set -u
TF_SIM=${TF_SIM:-$HOME/Code/paseo-sim}
LOCK=${DINOBOT_TF_LOCK:-$TF_SIM/.paseo-build.lock}; HPF=$LOCK.holder
case ${1:-status} in
take)
  ( source $TF_SIM/env.sh >/dev/null 2>&1 ) || { echo "on battery (env.sh charger guard): not taking the lock"; exit 75; }
  if [[ -e $LOCK ]]; then
    p=$(cat $LOCK)
    if kill -0 $p 2>/dev/null; then echo "lock held by live pid $p: $(ps -o command= -p $p)"; exit 75; fi
  fi
  # The holder sleeps at most 12 h: a forgotten lock frees itself (shlock takes over a dead pid).
  nohup sleep 43200 >/dev/null 2>&1 &!
  hp=$!
  if shlock -f $LOCK -p $hp; then echo $hp > $HPF; echo "lock taken: holder $hp"
  else kill $hp; echo "shlock refused: $(cat $LOCK 2>/dev/null)"; exit 75; fi ;;
release)
  hp=$(cat $HPF 2>/dev/null)
  if [[ -n $hp && "$(cat $LOCK 2>/dev/null)" == "$hp" ]]; then
    kill $hp 2>/dev/null; rm -f $LOCK $HPF; echo "lock released: holder $hp"
  else echo "not our lock: lock=$(cat $LOCK 2>/dev/null || echo none) holder=${hp:-none}"; rm -f $HPF; fi ;;
status)
  echo "lock=$(cat $LOCK 2>/dev/null || echo none) holder=$(cat $HPF 2>/dev/null || echo none)" ;;
*) echo "usage: lock.sh take|release|status"; exit 2 ;;
esac
