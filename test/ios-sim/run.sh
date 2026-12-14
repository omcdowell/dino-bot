#!/bin/bash
# iOS simulator layer: one command from the Linux host. Sends a commit's tree to the Mac over ssh,
# builds a simulator app there, runs the journeys and checks, and copies the results back.
#
#   test/ios-sim/run.sh [--ref <commit|branch>] [--update-baselines] [--only J2,J3,J4,steer-order,phone-store,mermaid]
#                       [--results <dir>] [--repo <git repo>] [--shards N]
#
# --shards N (or IOS_SIM_SHARDS): split the journeys and checks over N sim slots of the Mac, run at
# once (one build: the other shards wait on the build lock, then install the cached app), merged into
# one results folder (merge-shards.mjs). Needs N free slots (IOS_SIM_MAX_PARALLEL on the Mac).
# --repo: the repository holding the commit (default: the one this script is in), so a caller can run
# a commit's copy straight from git: bash <(git -C <repo> show <sha>:test/ios-sim/run.sh) --repo <repo> --ref <sha>
# Default ref: origin/next. Exit codes: 0 pass, 1 fail, 75 not run (Mac on battery, every sim slot
# busy or the build lock held; nothing was built), 2 usage or connection problem.
# Settings: IOS_SIM_SSH (ssh host alias of the Mac, default "mac"), IOS_SIM_ROOT (work folder on the
# Mac, default ~/code/paseo-sim/ios-sim there), IOS_SIM_RESULTS (where results land here, default
# ./ios-sim-results), IOS_SIM_COPY (what comes back: "auto" = on a pass the verdict, results,
# screens and small logs, on a failure also maestro/, device.log and xcodebuild.log; "all" = both
# always; Maestro's simulator-wide logs never come: they stay on the Mac), IOS_SIM_COPY_STREAMS
# (parallel ssh connections for the copy, default 4). These Mac-side settings are passed on when
# set here: IOS_SIM_LOCK_WAIT (seconds to wait for a sim slot and the build lock, default 0),
# IOS_SIM_MAX_PARALLEL, IOS_SIM_APP_CACHE, IOS_SIM_PREBUILD_CACHE, IOS_SIM_MAESTRO, IOS_SIM_DEVICE, IOS_SIM_PORT,
# IOS_SIM_BASELINES, IOS_SIM_LOCK, IOS_SIM_REUSE_APP=1 (reuse the last built app),
# IOS_SIM_FLAVOUR (default own), IOS_SIM_MODELS (local speech models for dictation-restart),
# IOS_SIM_SIMSLIM=0 (do not slim the simulator with simslim), IOS_SIM_SIMSLIM_PROFILE,
# IOS_SIM_DRIVER (xcuitest, the default, or maestro: what runs the flows; README "The direct driver").
# Used by release-next.sh before a release; the Mac's nightly agent runs mac/nightly.sh instead.
set -uo pipefail

REF=origin/next UPDATE="" ONLY="" RESULTS=${IOS_SIM_RESULTS:-$PWD/ios-sim-results} REPO="" SHARDS=${IOS_SIM_SHARDS:-1}
while [ $# -gt 0 ]; do
  case "$1" in
    --ref|--commit) REF=$2; shift 2 ;;
    --update-baselines) UPDATE=--update-baselines; shift ;;
    --only) ONLY=$2; shift 2 ;;
    --results) RESULTS=$2; shift 2 ;;
    --repo) REPO=$2; shift 2 ;;
    --shards) SHARDS=$2; shift 2 ;;
    -h|--help) sed -n '2,26p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
HOST=${IOS_SIM_SSH:-mac}
[ -n "$REPO" ] || REPO=$(git -C "$(dirname "$0")" rev-parse --show-toplevel) || exit 2
SHA=$(git -C "$REPO" rev-parse --verify "$REF^{commit}") || { echo "unknown ref: $REF" >&2; exit 2; }
STAMP=$(date -u +%Y%m%dT%H%M%SZ)-${SHA:0:12}
WORK=$(mktemp -d "${TMPDIR:-/tmp}/ios-sim-run.XXXXXX") || exit 2
# One ssh connection, reused by every command and poll (a new one costs 3-9 s over the tailnet on
# 12 Dec), compressed. The parallel copy opens its own connections (one TCP stream got ~50-130 KB/s,
# four together ~3x that).
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=30)
SSH=(ssh "${SSH_OPTS[@]}" -o ControlMaster=auto -o "ControlPath=$WORK/ssh-%C" -o ControlPersist=300 -o Compression=yes "$HOST")
SSH1=(ssh "${SSH_OPTS[@]}" -o ControlPath=none "$HOST")
finish() { ssh -o "ControlPath=$WORK/ssh-%C" -O exit "$HOST" >/dev/null 2>&1; rm -rf "$WORK"; }
trap finish EXIT
TIMES=""
mark() { TIMES+="$1 $2"$'\n'; }
T0=$(date +%s)

# Shards: this script once per list, at once, each a whole run of its own, then one merged folder.
case $SHARDS in ''|*[!0-9]*|0) SHARDS=1 ;; esac
if [ "$SHARDS" -gt 1 ]; then
  git -C "$REPO" show "$SHA:test/ios-sim/merge-shards.mjs" > "$WORK/merge-shards.mjs" 2>/dev/null \
    || { echo "${SHA:0:12} has no test/ios-sim/merge-shards.mjs: cannot shard" >&2; exit 2; }
  if [ -f "$0" ]; then cp "$0" "$WORK/run.sh"; else git -C "$REPO" show "$SHA:test/ios-sim/run.sh" > "$WORK/run.sh"; fi
  if [ -z "$ONLY" ]; then
    mkdir -p "$WORK/ids"
    git -C "$REPO" archive "$SHA" test/ios-sim test/lab | tar -x -C "$WORK/ids" || exit 2
    ONLY=$(node --input-type=module -e 'const { CHECKS } = await import(process.argv[1]); console.log(["J2", "J3", "J4", ...CHECKS.map((c) => c.id)].join(","))' "$WORK/ids/test/ios-sim/checks.mjs") \
      || { echo "could not list the checks of ${SHA:0:12}" >&2; exit 2; }
  fi
  mapfile -t LISTS < <(node "$WORK/merge-shards.mjs" --split "$ONLY" --n "$SHARDS")
  echo "ios-sim: $REF = ${SHA:0:12} in ${#LISTS[@]} shards on $HOST"
  T0=$(date +%s)
  for k in "${!LISTS[@]}"; do
    echo "  shard $((k + 1)): ${LISTS[$k]}"
    ( IOS_SIM_SHARDS=1 bash "$WORK/run.sh" --repo "$REPO" --ref "$SHA" --only "${LISTS[$k]}" --results "$WORK/shard-$k" $UPDATE < /dev/null 2>&1 \
        | sed -u "s/^/[$((k + 1))] /"; echo "${PIPESTATUS[0]}" > "$WORK/shard-$k.exit" ) &
  done
  wait
  DEST="$RESULTS/$STAMP"
  mkdir -p "$DEST"
  ARGS=()
  for k in "${!LISTS[@]}"; do
    d=$(ls -d "$WORK/shard-$k"/*/ 2>/dev/null | head -1); d=${d%/}
    [ -n "$d" ] || { d="$WORK/shard-$k/none"; mkdir -p "$d"; }
    ARGS+=(--shard "$d:$(cat "$WORK/shard-$k.exit" 2>/dev/null || echo 2):${LISTS[$k]}")
  done
  rc=$(node "$WORK/merge-shards.mjs" --out "$DEST" "${ARGS[@]}") || rc=2
  { for k in "${!LISTS[@]}"; do echo "shard $((k + 1)):"; cat "$WORK/shard-$k"/*/host-timings.txt 2>/dev/null; done
    echo "total_s $(( $(date +%s) - T0 ))"; } > "$DEST/host-timings.txt"
  echo "results: $DEST"
  head -1 "$DEST/summary.txt" 2>/dev/null
  exit "$rc"
fi

echo "ios-sim: $REF = ${SHA:0:12} on $HOST"
"${SSH[@]}" true || { echo "cannot reach $HOST over ssh" >&2; exit 2; }
# The Mac-side root, expanded there.
ROOT=$("${SSH[@]}" 'echo "${IOS_SIM_ROOT:-$HOME/code/paseo-sim/ios-sim}"') || exit 2
# Two runs of one commit can start in the same second (shards, or two gates): a suffix keeps their
# Mac folders apart (the name still sorts by time for prune.sh).
RUNID=$STAMP-$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')
SRC="$ROOT/src/$RUNID"
OUT="$ROOT/results/$RUNID"

# The tree at that commit, as git archive makes it (no working-tree changes, no .git). Sent as an
# rsync delta against the last tree sent ($ROOT/sent, cloned copy-on-write into src/<stamp>): only
# changed files cross the link (the whole tree is 75 MB; it took 6 min on 12 Dec). Without rsync on
# both sides, a zstd (else gzip) tar stream.
t=$(date +%s)
STAGE=$WORK/tree
mkdir -p "$STAGE"
git -C "$REPO" archive --format=tar "$SHA" | tar -x -C "$STAGE" && echo "$SHA" > "$STAGE/COMMIT" || { echo "could not export the tree" >&2; exit 2; }
# APPKEY (RS1): the Mac's app cache is keyed by what goes INTO the app, not by the commit, so a
# commit that changes only the bots, the server, docs or tests reuses the app built for an earlier
# commit (a build is ~7 min). The key is git's own hashes of: paseo/ minus the packages and folders
# the app does not bundle (server, cli, desktop, docs, examples, skills), lib/product.json (the
# version the app shows) and test/ios-sim/mac (how the app is built). Any change there = new key.
app_key() {
  local sha=$1 ids
  ids=$( { git -C "$REPO" ls-tree "$sha:paseo" | grep -v -E $'\t(docs|public-docs|plugin-examples|skills|fastlane|packages|[^/]*\\.md)$'
           git -C "$REPO" ls-tree "$sha:paseo/packages" | grep -v -E $'\t(server|cli|desktop)$'
           git -C "$REPO" rev-parse "$sha:lib/product.json" "$sha:test/ios-sim/mac"; } ) || return 1
  printf 'appkey v1\n%s\n' "$ids" | git hash-object --stdin
}
if [ "${IOS_SIM_APP_KEY:-1}" != 0 ] && k=$(app_key "$SHA" 2>/dev/null) && [ -n "$k" ]; then echo "$k" > "$STAGE/APPKEY"; fi
sent=""
if command -v rsync >/dev/null && "${SSH[@]}" 'command -v rsync >/dev/null'; then
  "${SSH[@]}" "mkdir -p '$ROOT/src' && if [ -d '$ROOT/sent' ]; then cp -cR '$ROOT/sent' '$SRC' 2>/dev/null || cp -R '$ROOT/sent' '$SRC'; else mkdir -p '$SRC'; fi" \
    && rsync -rlt --checksum --delete -e "ssh ${SSH_OPTS[*]} -o ControlPath=$WORK/ssh-%C" "$STAGE/" "$HOST:$SRC/" \
    && sent="rsync delta"
  # The next run's base (renamed into place, so a run cloning it meanwhile sees a whole tree). Two
  # uploads at once (shards): the refresh is under sent.lock and the loser skips it.
  [ -n "$sent" ] && "${SSH[@]}" "cd '$ROOT' && find . -maxdepth 1 -name sent.lock -mmin +10 -exec rmdir {} + 2>/dev/null; mkdir sent.lock 2>/dev/null || exit 0; rm -rf sent.new.$$ && { cp -cR '$SRC' sent.new.$$ 2>/dev/null || cp -R '$SRC' sent.new.$$; } && { rm -rf sent.old.$$; [ -d sent ] && mv sent sent.old.$$; mv sent.new.$$ sent; rm -rf sent.old.$$; }; rmdir sent.lock" >/dev/null 2>&1
fi
if [ -z "$sent" ]; then
  if command -v zstd >/dev/null && "${SSH[@]}" 'PATH=$PATH:/opt/homebrew/bin; command -v zstd >/dev/null'; then
    tar -C "$STAGE" -c . | zstd -q -T0 -6 | "${SSH[@]}" "PATH=\$PATH:/opt/homebrew/bin; rm -rf '$SRC' && mkdir -p '$SRC' && zstd -dq | tar -x -C '$SRC'" && sent="tar+zstd"
  else
    tar -C "$STAGE" -cz . | "${SSH[@]}" "rm -rf '$SRC' && mkdir -p '$SRC' && tar -xz -C '$SRC'" && sent="tar+gzip"
  fi
fi
[ -n "$sent" ] || { echo "could not send the tree" >&2; exit 2; }
mark upload_s $(( $(date +%s) - t ))
echo "ios-sim: tree sent ($sent) in $(( $(date +%s) - t )) s"

# Mac-side settings set here go along (IOS_SIM_LOCK_WAIT, IOS_SIM_MAESTRO, IOS_SIM_DEVICE, ...).
FWD=""
for v in IOS_SIM_LOCK IOS_SIM_LOCK_WAIT IOS_SIM_MAX_PARALLEL IOS_SIM_APP_CACHE IOS_SIM_PREBUILD_CACHE IOS_SIM_MAESTRO IOS_SIM_DEVICE IOS_SIM_PORT IOS_SIM_BASELINES IOS_SIM_REUSE_APP IOS_SIM_FLAVOUR IOS_SIM_MODELS IOS_SIM_SIMSLIM IOS_SIM_SIMSLIM_PROFILE IOS_SIM_DRIVER; do
  [ -n "${!v:-}" ] && FWD+="$v=$(printf '%q' "${!v}") "
done
# The run is detached on the Mac (a dropped ssh session must not kill a 30-minute build), then
# followed here: its log is shown as it grows, and its exit code is read from <out>/exit.
t=$(date +%s)
"${SSH[@]}" "mkdir -p '$OUT' && cd '$OUT' && nohup env ${FWD}bash -l '$SRC/test/ios-sim/mac/run-on-mac.sh' --src '$SRC' --out '$OUT' $UPDATE ${ONLY:+--only '$ONLY'} > '$OUT/console.log' 2>&1 < /dev/null & echo started" \
  || { echo "could not start the run" >&2; exit 2; }
# The poll must exit 0 while the run is still going: a non-zero exit counts as a lost Mac.
# shellcheck disable=SC2016
FOLLOW='n=$(wc -l < console.log 2>/dev/null | tr -d " "); n=${n:-0}; tail -n +$((SEEN + 1)) console.log 2>/dev/null; echo "@@seen $n"; if [ -f exit ]; then echo "@@exit $(cat exit)"; fi'
SEEN=0 rc="" lost=0 POLL=${IOS_SIM_POLL:-15}
while [ -z "$rc" ]; do
  if out=$("${SSH[@]}" "cd '$OUT' && SEEN=$SEEN; $FOLLOW" 2>/dev/null); then
    lost=0
    printf '%s\n' "$out" | grep -v '^@@' | grep -v '^$'
    SEEN=$(printf '%s\n' "$out" | sed -n 's/^@@seen //p')
    rc=$(printf '%s\n' "$out" | sed -n 's/^@@exit //p')
  else
    lost=$((lost + 1))
    echo "(Mac unreachable, retrying: $lost)"
    [ "$lost" -ge $((3600 / POLL)) ] && { echo "lost the Mac for an hour; the run may still finish there: $OUT" >&2; exit 2; }
  fi
  [ -n "$rc" ] || sleep "$POLL"
done
mark mac_run_s $(( $(date +%s) - t ))

# The results: one zstd archive made on the Mac, fetched in parallel byte ranges over separate
# connections and checked by sha256 (12 Dec: 354 MB as a plain tar stream took an hour).
t=$(date +%s)
DEST="$RESULTS/$STAMP"
mkdir -p "$DEST"
COPY=${IOS_SIM_COPY:-auto}
EXCL="--exclude ./work --exclude device-simulator.log --exclude ./results.tar.zst"
[ "$COPY" != all ] && [ "$rc" = 0 ] && EXCL+=" --exclude ./maestro --exclude ./device.log --exclude ./xcodebuild.log"
copied=""
# shellcheck disable=SC2016
meta=$("${SSH[@]}" "PATH=\$PATH:/opt/homebrew/bin; cd '$OUT' && command -v zstd >/dev/null && COPYFILE_DISABLE=1 tar -c $EXCL . | zstd -q -T0 -6 > results.tar.zst && echo \"\$(wc -c < results.tar.zst | tr -d ' ') \$(shasum -a 256 results.tar.zst | cut -d' ' -f1)\"" 2>/dev/null)
size=${meta%% *} sum=${meta##* }
if [ -n "$meta" ] && [ -n "$size" ] && command -v zstd >/dev/null; then
  get_parts() { # get_parts <streams>
    local n=$1 mib=$((1024 * 1024)) chunks per i pids=()
    chunks=$(( (size + mib - 1) / mib )); per=$(( (chunks + n - 1) / n )); [ "$per" -lt 1 ] && per=1
    for ((i = 0; i * per < chunks; i++)); do
      "${SSH1[@]}" "dd if='$OUT/results.tar.zst' bs=$mib skip=$((i * per)) count=$per 2>/dev/null" > "$WORK/part.$(printf %03d "$i")" &
      pids+=($!)
    done
    local ok=1; for p in "${pids[@]}"; do wait "$p" || ok=0; done
    [ "$ok" = 1 ] && cat "$WORK"/part.* > "$WORK/results.tar.zst" && rm -f "$WORK"/part.*
  }
  streams=${IOS_SIM_COPY_STREAMS:-4}; [ "$size" -lt 2000000 ] && streams=1
  for attempt in 1 2; do
    if get_parts "$streams" && [ "$(sha256sum "$WORK/results.tar.zst" | cut -d' ' -f1)" = "$sum" ]; then
      zstd -dq < "$WORK/results.tar.zst" | tar -x -C "$DEST" 2>/dev/null && copied="$size bytes zstd, $streams stream(s)"
      break
    fi
    rm -f "$WORK"/part.* "$WORK/results.tar.zst"; streams=1
    echo "(results copy did not check out; retrying in one stream)"
  done
  "${SSH[@]}" "rm -f '$OUT/results.tar.zst'" 2>/dev/null
fi
if [ -z "$copied" ]; then
  "${SSH[@]}" "COPYFILE_DISABLE=1 tar -C '$OUT' -cz $EXCL ." | tar -xz -C "$DEST" 2>/dev/null && copied="tar+gzip stream"
fi
mark copy_s $(( $(date +%s) - t ))
mark total_s $(( $(date +%s) - T0 ))
echo "$HOST:$OUT" > "$DEST/mac-results.txt"
printf 'sent %s\ncopied %s (IOS_SIM_COPY=%s)\n%s' "$sent" "${copied:-FAILED}" "$COPY" "$TIMES" > "$DEST/host-timings.txt"
echo "ios-sim: results copied (${copied:-FAILED}) in $(( $(date +%s) - t )) s; everything else stays on the Mac: $HOST:$OUT"
# The Mac side removes the sent tree when the run ends, pass or fail (the slot's tree keeps the last
# run's copy, to reproduce a failure), and keeps the newest results (mac/prune.sh). This is a no-op
# then; it covers a runner from before that change.
"${SSH[@]}" "rm -rf '$SRC'" 2>/dev/null
echo "results: $DEST"
head -1 "$DEST/summary.txt" 2>/dev/null
exit "$rc"
