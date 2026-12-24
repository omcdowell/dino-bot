#!/bin/sh
# Start a herdr worker (pi, or Claude Code) on a brief: one workspace per project, one tab per task.
#
#   sh launch.sh [--engine pi|cc|agy] <name> <brief-file> <minutes> [cwd]
#
# --engine (or WORKER_ENGINE): pi or cc, the interactive Claude Code TUI (`claude`, run by
# herdr's claude kind), or agy, the interactive Antigravity TUI (opt-in; see launch-agy.sh for its
# AGY_WORKER_MODEL / AGY_WORKER_EFFORT; it shares the owner's Google AI quota with the Antigravity bots). Everything else is the same for both: the brief, the first prompt, the
# bot-dm report, bot-worker add, the skill shortlist. cc only (see SKILL.md, "Claude Code workers"):
#   CC_WORKER_CONFIG_DIR  CLAUDE_CONFIG_DIR for the worker (its own login and settings); empty: the
#                 user's own Claude Code login. DINOBOT_CLAUDE_CONFIG_DIR, when set, comes first
#                 (the login the app's Claude Code card shows)
#   CC_WORKER_BASE_URL    ANTHROPIC_BASE_URL for the worker (a proxy holding the login), with
#                 CC_WORKER_AUTH_TOKEN (default: proxy) as ANTHROPIC_AUTH_TOKEN
#   CC_WORKER_MODEL       claude --model (default: WORKER_MODEL / BOTS_WORKER_MODEL when it is an
#                 anthropic/ model, its :thinking as --effort; else Claude Code's default)
#   CC_WORKER_TOOLS       claude --tools (default Bash,Read,Edit,Write,Glob,Grep,Skill: the token trim)
#   WORKER_BUDGET_USD     budget in US$ shown next to the spend in the status line (default: the
#                 first "US$<n>" in the brief; optional). Advisory, as for pi: the bot stops
#                 the worker at it. Files go to <brief without .md>.cc/
#
# Run it in the bot's own shell (not in a worker pane). Env:
#   BOT           your bot name (folder under the bots root); default: the current folder when
#                 it is directly under $PASEO_BOTS_ROOT
#   PROJECT       workspace label (default: the last path part of cwd)
#   WORKER_MODEL  pi --model for this worker (default: the bot's .bot.json "workers".model, else
#                 the model chosen for workers in setup, $BOTS_WORKER_MODEL; empty: pi's own defaults)
# Without --engine or WORKER_ENGINE: the bot's .bot.json "workers".engine, else the host's default
# (.settings.json workerEngine, the app's Settings), else Claude Code when it is signed in, else pi
# (worker-default.mjs next to this script).
#   PI_CODING_AGENT_DIR  pi's folder for sign-ins, settings and packages. The worker uses the
#                 same one as the bots: this variable when set (the daemon's, which the bot's
#                 shell inherits), else DinoBot's own (DINOBOT_PI_DIR, else $DINOBOT_HOME/pi:
#                 where the app's Providers page signs in). Only when that folder exists; else
#                 pi's default (~/.pi/agent).
#   WORKER_SKILLS more skill files or folders for the worker, colon-separated (each becomes
#                 --skill <path>), added to the bundled worker shortlist. The entry `none` drops
#                 the shortlist (WORKER_SKILLS=none: no skills at all; none:/x/y: only /x/y).
# The worker's pi always starts with --no-skills, so it sees only the bundled shortlist
# (worker-skills.txt next to this script: folders next to this skill's folder) plus
# WORKER_SKILLS: not the bot's skills, not the user's global ones, not this one.
#   WORKER_COMPACT_EXT  pi extension that caps the worker's context (default
#                 worker-compact-cap.ts next to this script; loaded only when the file exists;
#                 empty: none)
#   PI_WORKER_COMPACT_AT  that extension's cap in tokens for this one worker (its own default
#                 otherwise); set in the worker's pane, as an env prefix on pi would not reach it
# <bot folder>/.worker-rules.md (optional; the folder of the bot that starts the worker): when it is there and not
# empty, the first prompt, on any engine, also names it as standing instructions to follow before reporting.
# Prints one JSON line (also written to <brief without .md>.launch.json) with the pane and the
# pi session id needed to resume the worker. Exit 0 started, 1 a step failed, 2 usage error.
set -eu

usage() {
  echo "usage: launch.sh <name> <brief-file> <minutes> [cwd]   (first, optional: --engine pi|cc|agy|codex)" >&2
  exit 2
}
fail() {
  echo "launch: $*" >&2
  exit 1
}
# The engine: --engine, else WORKER_ENGINE, else the bot's and then everyone's default (worker-default.mjs, below).
ENGINE=${WORKER_ENGINE:-}
if [ "${1:-}" = --engine ]; then
  [ $# -ge 2 ] || usage
  ENGINE=$2
  shift 2
fi
case $ENGINE in '' | pi | cc | agy | codex) ;; *) echo "launch: engine must be pi, cc, agy or codex" >&2; exit 2 ;; esac
[ $# -ge 3 ] && [ $# -le 4 ] || usage
NAME=$1
BRIEF=$2
MINUTES=$3
CWD=${4:-$PWD}

printf '%s\n' "$NAME" | grep -Eq '^[a-z][a-z0-9_-]{0,31}$' || { echo "launch: name must match [a-z][a-z0-9_-]{0,31}" >&2; exit 2; }
case $MINUTES in '' | *[!0-9]*) echo "launch: minutes must be a whole number" >&2; exit 2 ;; esac
case ${PI_WORKER_COMPACT_AT:-0} in *[!0-9]*) echo "launch: PI_WORKER_COMPACT_AT must be a whole number of tokens" >&2; exit 2 ;; esac
[ -f "$BRIEF" ] || { echo "launch: no brief file at $BRIEF" >&2; exit 2; }
[ -d "$CWD" ] || { echo "launch: no folder at $CWD" >&2; exit 2; }
BRIEF="$(cd "$(dirname "$BRIEF")" && pwd)/$(basename "$BRIEF")"
CWD=$(cd "$CWD" && pwd)

BOT=${BOT:-}
# Real paths (pwd -P): the old ~/bots is a symlink to DINOBOT_HOME/data/bots for one release.
if [ -z "$BOT" ] && [ -n "${PASEO_BOTS_ROOT:-}" ] && [ -d "$PASEO_BOTS_ROOT" ] && [ "$(dirname "$(pwd -P)")" = "$(cd "$PASEO_BOTS_ROOT" && pwd -P)" ]; then
  BOT=$(basename "$PWD")
fi
# A bot's own folder holds its .optchat-profile marker (Claude Code bots have no PASEO_BOTS_ROOT in their shell).
if [ -z "$BOT" ] && [ -f "$PWD/.optchat-profile" ]; then
  BOT=$(basename "$PWD")
fi
[ -n "$BOT" ] || { echo "launch: set BOT=<your bot name> (or run from your bot folder)" >&2; exit 2; }
[ -n "${PASEO_BOTS_ROOT:-}" ] || [ ! -f "$PWD/.optchat-profile" ] || [ "$(basename "$PWD")" != "$BOT" ] || PASEO_BOTS_ROOT=$(dirname "$PWD")
PROJECT=${PROJECT:-$(basename "$CWD")}
# Defaults (worker-default.mjs): engine WORKER_ENGINE > the bot's .bot.json "workers" > the host's setting (the app's
# Settings) > Claude Code if signed in, else pi; model WORKER_MODEL > .bot.json "workers" > the host's worker model.
DEFAULTS=$(BOT=$BOT PASEO_BOTS_ROOT=${PASEO_BOTS_ROOT:-} WORKER_ENGINE=$ENGINE node "$(cd "$(dirname "$0")" && pwd)/worker-default.mjs") ||
  fail "cannot read the worker defaults"
ENGINE=$(printf '%s\n' "$DEFAULTS" | sed -n 1p)
MODEL=$(printf '%s\n' "$DEFAULTS" | sed -n 2p)
RULES=$(printf '%s\n' "$DEFAULTS" | sed -n 3p)
SESSION_ID="$NAME-$(date +%Y%m%d-%H%M%S)"
# Claude Code wants a UUID session id.
[ "$ENGINE" != cc ] || SESSION_ID=$(node -e 'process.stdout.write(require("crypto").randomUUID())')
# agy and codex pick their own conversation/thread ids.
[ "$ENGINE" != agy ] && [ "$ENGINE" != codex ] || SESSION_ID=

# get <path.to.value>: reads herdr's JSON on stdin (node is always there; jq may not be).
get() {
  node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>{let v=JSON.parse(s);for(const k of process.argv[1].split("."))v=v==null?v:v[k];process.stdout.write(v==null?"":String(v))})' "$1"
}

# Without claude, herdr would wait a minute on a pane that only says "command not found".
[ "$ENGINE" != cc ] || command -v claude >/dev/null 2>&1 ||
  fail "claude (Claude Code) is not on PATH; install it, or use --engine pi"

if herdr agent get "$NAME" >/dev/null 2>&1; then
  fail "a live worker is already named $NAME; pick another name"
fi

# This launch's id and start time, taken before the engine starts and given to bot-worker add
# (--launch-id, --since): the registry record is written only after the first prompt arrived, and a
# first turn can fail before that (bad login, wrong model, no credit); its error must still count.
read -r LAUNCH_SINCE LAUNCH_RAND <<EOF_LAUNCH
$(node -e 'process.stdout.write(new Date().toISOString()+" "+require("crypto").randomBytes(5).toString("hex"))')
EOF_LAUNCH
LAUNCH_ID="$NAME-$LAUNCH_RAND"

# Workspace per project: reuse the one labelled $PROJECT, else create it and use its first tab.
WS=$(herdr workspace list | node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>{const w=(JSON.parse(s).result?.workspaces??[]).find((x)=>x.label===process.argv[1]);process.stdout.write(w?w.workspace_id:"")})' "$PROJECT")
if [ -n "$WS" ]; then
  OUT=$(herdr tab create --workspace "$WS" --cwd "$CWD" --label "$NAME" --no-focus)
  TAB=$(printf '%s' "$OUT" | get result.tab.tab_id)
else
  OUT=$(herdr workspace create --cwd "$CWD" --label "$PROJECT" --no-focus)
  WS=$(printf '%s' "$OUT" | get result.workspace.workspace_id)
  TAB=$(printf '%s' "$OUT" | get result.tab.tab_id)
  herdr tab rename "$TAB" "$NAME" >/dev/null
fi
PANE=$(printf '%s' "$OUT" | get result.root_pane.pane_id)
[ -n "$PANE" ] || fail "herdr gave no pane id: $OUT"

if [ "$ENGINE" = cc ]; then
  . "$(cd "$(dirname "$0")" && pwd)/launch-cc.sh"
elif [ "$ENGINE" = agy ]; then
  . "$(cd "$(dirname "$0")" && pwd)/launch-agy.sh"
elif [ "$ENGINE" = codex ]; then
  . "$(cd "$(dirname "$0")" && pwd)/launch-codex.sh"
else
# Same pi sign-ins as the bots (see PI_CODING_AGENT_DIR above): set in the pane's shell, which herdr
# then types `pi ...` into (after the shell's own start-up files, so they cannot undo it).
PIDIR=${PI_CODING_AGENT_DIR:-}
[ -n "$PIDIR" ] || [ -z "${DINOBOT_HOME:-}${DINOBOT_PI_DIR:-}" ] || PIDIR=${DINOBOT_PI_DIR:-$DINOBOT_HOME/pi}
case $PIDIR in "~") PIDIR=$HOME ;; "~/"*) PIDIR=$HOME/${PIDIR#"~/"} ;; esac
if [ -n "$PIDIR" ] && [ -d "$PIDIR" ]; then
  PIDIR=$(cd "$PIDIR" && pwd)
  Q=$(printf '%s' "$PIDIR" | sed "s/'/'\\\\''/g")
  herdr pane run "$PANE" "export PI_CODING_AGENT_DIR='$Q'" >/dev/null || fail "cannot set PI_CODING_AGENT_DIR in pane $PANE"
  sleep 1
fi
if [ -n "${PI_WORKER_COMPACT_AT:-}" ]; then
  herdr pane run "$PANE" "export PI_WORKER_COMPACT_AT=$PI_WORKER_COMPACT_AT" >/dev/null || fail "cannot set PI_WORKER_COMPACT_AT in pane $PANE"
  sleep 1
fi
set -- --no-skills --session-id "$SESSION_ID" --name "$NAME"
COMPACT_EXT=${WORKER_COMPACT_EXT-$(cd "$(dirname "$0")" && pwd)/worker-compact-cap.ts}
[ -z "$COMPACT_EXT" ] || [ ! -f "$COMPACT_EXT" ] || set -- "$@" --extension "$COMPACT_EXT"
# Bundled shortlist first (unless WORKER_SKILLS has `none`), then WORKER_SKILLS.
case ":${WORKER_SKILLS:-}:" in
  *:none:*) ;;
  *)
    HERE=$(cd "$(dirname "$0")" && pwd)
    if [ -f "$HERE/worker-skills.txt" ]; then
      for s in $(sed 's/#.*//' "$HERE/worker-skills.txt"); do
        [ ! -f "$HERE/../$s/SKILL.md" ] || set -- "$@" --skill "$(cd "$HERE/../$s" && pwd)"
      done
    fi
    ;;
esac
if [ -n "${WORKER_SKILLS:-}" ]; then
  OLDIFS=$IFS
  IFS=:
  for s in $WORKER_SKILLS; do
    [ -z "$s" ] || [ "$s" = none ] || set -- "$@" --skill "$s"
  done
  IFS=$OLDIFS
fi
[ -z "$MODEL" ] || set -- --model "$MODEL" "$@"
OUT=$(herdr agent start "$NAME" --kind pi --pane "$PANE" --timeout 60000 -- "$@") ||
  fail "pi did not start in pane $PANE (tab $TAB left open to inspect: herdr pane read $PANE --source recent)"
SESSION_FILE=$(printf '%s' "$OUT" | get result.agent.agent_session.value)
fi

# A plain `if`: an apostrophe inside "${RULES:+...}" is an opening quote to bash (macOS's /bin/sh), not to dash.
RULES_TEXT=
if [ -n "$RULES" ]; then
  RULES_TEXT=" Before you report, also follow $RULES: standing instructions for this bot's workers."
fi
# In the middle of the prompt: prompt_unsent (below) looks for its first and last 24 characters.
PROMPT="Read and carry out $BRIEF (about $MINUTES min).$RULES_TEXT When done, report with: bot-dm $BOT --from worker:$NAME --kind report --text \"<one-line status; report path>\". If you are stuck (a decision, permission or sign-in you need, an error you cannot fix), send: bot-dm $BOT --from worker:$NAME --kind report --status blocked --text \"BLOCKED: <what you need>\", then wait. Never ask a question only in your own chat."
arrived() {
  if [ "$ENGINE" = agy ] || [ "$ENGINE" = codex ]; then
    # No session file to read yet: the agent at work (herdr's status) means the prompt went in.
    herdr agent get "$NAME" 2>/dev/null | grep -qE '"agent_status": *"(working|blocked)"'
    return
  fi
  [ "$ENGINE" != cc ] || SESSION_FILE=$(cc_session_file)
  [ -n "$SESSION_FILE" ] && [ -f "$SESSION_FILE" ] && grep -qF "$BRIEF" "$SESSION_FILE"
}
# prompt_unsent: 0 when the pane's visible screen shows our prompt sitting in the agent's input box: the lines
# between the last two horizontal rules (────, at least 10 long, maybe titled) of the screen (Claude Code's "❯ " box; pi's editor)
# hold the prompt's first or last 24 characters, or a collapsed paste ("[Pasted text #1 +N lines]"). Text a shell
# echoed before the TUI was up is not inside a box, so it never counts.
prompt_unsent() {
  herdr pane read "$PANE" --source visible 2>/dev/null | node -e '
const strip = (s) => s.replace(/\s+/g, "");
const lines = process.argv[1].split("\n");
const head = strip(lines[0].slice(0, 24));
const tail = strip(lines[lines.length - 1].slice(-24));
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  const screen = s.split("\n");
  const rules = [];
  // A rule starts and ends with ─/━ and has a run of at least 10 of them; it may carry a title, as Claude Code
  // started with --name draws its top rule ("────── <name> ─"). Shell lines and prose do not start and end so.
  screen.forEach((l, i) => { const t = l.trim(); if (/^[─━]/.test(t) && /[─━]$/.test(t) && /[─━]{10}/.test(t)) rules.push(i); });
  if (rules.length < 2) process.exit(1);
  const box = strip(screen.slice(rules[rules.length - 2] + 1, rules[rules.length - 1]).join("")).replace(/^[❯>]+/, "");
  const ok = box !== "" && (box.includes("[Pastedtext") || box.includes("[paste") || (head.length >= 8 && box.includes(head)) || (tail.length >= 8 && box.includes(tail)));
  process.exit(ok ? 0 : 1);
});' "$PROMPT"
}
# herdr's error stays off the console unless the prompt is really not confirmed (a first turn that ends at once never
# shows "working": agent_prompt_stalled with the prompt safely in).
CONFIRM_WAIT_S=${LAUNCH_CONFIRM_WAIT_S:-180}
CONFIRM_POLL_S=${LAUNCH_CONFIRM_POLL_S:-2}
case $CONFIRM_WAIT_S in '' | *[!0-9]*) fail "LAUNCH_CONFIRM_WAIT_S must be a whole number of seconds" ;; esac
PROMPT_T0=$(date +%s)
if ! PROMPT_ERR=$(herdr agent prompt "$NAME" "$PROMPT" --wait --until working --until blocked --timeout 60000 2>&1 >/dev/null); then
  # agent_prompt_stalled / timeout: herdr gives up after its own fixed 5 s check, which a slow start (loaded host,
  # the agent still drawing its UI) fails although the prompt may still arrive (the session file is the record; for
  # agy and codex, herdr's working/blocked status). So poll for it every CONFIRM_POLL_S for up to CONFIRM_WAIT_S from
  # the prompt. The text can also sit unsent in the input box (typed while the agent was still starting): then one
  # Enter submits it. At most one, and never blind: a second or blind Enter could send an empty turn or the prompt
  # twice.
  ENTER_SENT=0
  until arrived; do
    [ $(($(date +%s) - PROMPT_T0)) -lt "$CONFIRM_WAIT_S" ] || break
    if [ "$ENTER_SENT" = 0 ] && prompt_unsent; then
      ENTER_SENT=1
      herdr agent send-keys "$NAME" enter >/dev/null 2>&1 || true
    fi
    sleep "$CONFIRM_POLL_S"
  done
  arrived || fail "first prompt not confirmed after $(($(date +%s) - PROMPT_T0)) s (window $CONFIRM_WAIT_S s; Enter pressed: $ENTER_SENT; herdr: $PROMPT_ERR); check with: herdr agent read $NAME --source recent-unwrapped --lines 40"
fi

# cc: the transcript where Claude Code really wrote it (launch-cc.sh), now that the first prompt is in.
[ "$ENGINE" != cc ] || SESSION_FILE=$(cc_session_file)

# agy: its conversation id (agy --conversation <id> resumes it); empty when its log did not name one.
[ "$ENGINE" != agy ] || SESSION_ID=$(agy_conversation)
[ "$ENGINE" != agy ] || [ -n "$SESSION_ID" ] || echo "launch: agy's conversation id not found in $AGY_LOG; this worker cannot be resumed by id" >&2

# --session: the session file, so `bot-worker list` can tell a stall from it (herdr reports none for Claude Code).
# --launch-id/--since: this launch (see above); --engine/--session-id: what a resume needs;
# --minutes: how long a Claude Code worker may wait on a background job before it counts as stalled.
# An older bot-worker refuses the newer flags: the record still goes in with fewer of them.
bot-worker add "$NAME" --pane "$PANE" --bot "$BOT" ${SESSION_FILE:+--session "$SESSION_FILE"} \
  --launch-id "$LAUNCH_ID" --since "$LAUNCH_SINCE" --engine "$ENGINE" ${SESSION_ID:+--session-id "$SESSION_ID"} --minutes "$MINUTES" >/dev/null 2>&1 ||
  bot-worker add "$NAME" --pane "$PANE" --bot "$BOT" ${SESSION_FILE:+--session "$SESSION_FILE"} \
  --launch-id "$LAUNCH_ID" --since "$LAUNCH_SINCE" --engine "$ENGINE" ${SESSION_ID:+--session-id "$SESSION_ID"} >/dev/null 2>&1 ||
  bot-worker add "$NAME" --pane "$PANE" --bot "$BOT" ${SESSION_FILE:+--session "$SESSION_FILE"} >/dev/null 2>&1 ||
  bot-worker add "$NAME" --pane "$PANE" --bot "$BOT" >/dev/null || echo "launch: bot-worker add failed; run it yourself: bot-worker add $NAME" >&2

INFO=$(node -e 'const [name,bot,project,workspace,tab,pane,cwd,brief,minutes,model,session_id,session_file,engine,cc,launch_id,since,agy,effort]=process.argv.slice(1);process.stdout.write(JSON.stringify({name,bot,project,workspace,tab,pane,cwd,brief,minutes:Number(minutes),model:model||null,session_id,session_file,launch_id,since,...(engine==="cc"?{engine,cc_dir:cc}:engine==="agy"?{engine,agy_dir:agy,effort}:engine==="codex"?{engine,effort}:{})}))' \
  "$NAME" "$BOT" "$PROJECT" "$WS" "$TAB" "$PANE" "$CWD" "$BRIEF" "$MINUTES" "$MODEL" "$SESSION_ID" "$SESSION_FILE" "$ENGINE" "${CCDIR:-}" "$LAUNCH_ID" "$LAUNCH_SINCE" "${AGYDIR:-}" "${EFFORT:-}")
printf '%s\n' "$INFO" >"${BRIEF%.md}.launch.json"
printf '%s\n' "$INFO"
