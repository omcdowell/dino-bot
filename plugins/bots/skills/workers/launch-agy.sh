# Sourced by launch.sh for --engine agy (not run on its own): starts the interactive Antigravity TUI (`agy`,
# unmodified, on its own Google sign-in: nothing here touches its auth) in $PANE through herdr's agy kind.
# In: NAME BRIEF CWD PANE TAB MODEL, launch.sh's fail() and get(). Out: SESSION_FILE (empty), MODEL, AGYDIR,
# AGY_LOG and agy_conversation (call it after the first prompt: prints agy's conversation id, or nothing).
#
# Opt-in only (--engine agy, WORKER_ENGINE=agy, or .bot.json "workers".engine "agy"): agy workers share the
# owner's Google AI Pro quota with the Antigravity bots.
#   AGY_WORKER_MODEL   agy --model (default: WORKER_MODEL when it is agy/<model>[:effort] or gemini-…[:effort];
#                      else gemini-4-neon)
#   AGY_WORKER_EFFORT  the thinking level: low | medium | high | xhigh | max (default: the model's :effort, else
#                      high: thinking on). agy 1.5.23 refuses --effort for gemini-4-neon ("--effort is not supported
#                      for model"), so the level goes into agy's combined slug: --model gemini-4-neon-high
#   AGY_BIN            the agy binary (default: agy on PATH, else ~/.local/bin/agy)
# Always --dangerously-skip-permissions (an unattended worker; the owner's choice for agy, 4 Dec), and
# --log-file <brief without .md>.agy/agy.log: agy's log names the conversation it creates, which a resume
# needs (agy --conversation <id>). No skill shortlist: agy has no --skill flag (TODO).
AGYDIR="${BRIEF%.md}.agy"
mkdir -p "$AGYDIR" || fail "cannot create $AGYDIR"
AGY_LOG="$AGYDIR/agy.log"
: >"$AGY_LOG" || fail "cannot write $AGY_LOG"
AGY_BIN=${AGY_BIN:-$(command -v agy 2>/dev/null || true)}
[ -n "$AGY_BIN" ] || [ ! -x "$HOME/.local/bin/agy" ] || AGY_BIN=$HOME/.local/bin/agy
[ -n "$AGY_BIN" ] && [ -x "$AGY_BIN" ] || fail "agy (Antigravity) is not on PATH or in ~/.local/bin; install it, or use --engine pi|cc"
AGY_BINDIR=$(cd "$(dirname "$AGY_BIN")" && pwd)

# Model and thinking level: AGY_WORKER_MODEL, else the worker model when it is an agy one, else gemini-4-neon:high.
EFFORT=${AGY_WORKER_EFFORT:-}
M=${AGY_WORKER_MODEL:-}
if [ -z "$M" ]; then
  case $MODEL in
    agy/* | antigravity/* | gemini-*) M=$MODEL ;;
    '') ;;
    *) echo "launch: worker model $MODEL is not an agy model; agy uses gemini-4-neon (set AGY_WORKER_MODEL)" >&2 ;;
  esac
fi
M=${M#agy/}
M=${M#antigravity/}
case $M in *:*) [ -n "$EFFORT" ] || EFFORT=${M##*:}; M=${M%%:*} ;; esac
MODEL=${M:-gemini-4-neon}
EFFORT=${EFFORT:-high}
case $EFFORT in low | medium | high | xhigh | max) ;; *) fail "agy effort must be low, medium, high, xhigh or max (got $EFFORT)" ;; esac
# agy's own slug <model>-<level> (agy models), unless the model already names its level.
case $MODEL in *-low | *-medium | *-high | *-xhigh | *-max) EFFORT=${MODEL##*-} ;; *) MODEL=$MODEL-$EFFORT ;; esac

# The pane's shell: agy's folder on PATH (the first manual launch failed without ~/.local/bin), and PASEO_HOME
# over a PASEO_HOST from ~/.bashrc (bot-dm refuses both; as launch-cc.sh).
Q=$(printf '%s' "$AGY_BINDIR" | sed "s/'/'\\\\''/g")
herdr pane run "$PANE" "export PATH='$Q':\"\$HOME/.local/bin:\$PATH\"; [ -z \"\${PASEO_HOME:-}\" ] || unset PASEO_HOST" >/dev/null ||
  fail "cannot set PATH in pane $PANE"
sleep 1

set -- --model "$MODEL" --dangerously-skip-permissions --log-file "$AGY_LOG"
OUT=$(herdr agent start "$NAME" --kind agy --pane "$PANE" --timeout 60000 -- "$@") ||
  fail "agy did not start in pane $PANE (tab $TAB left open to inspect: herdr pane read $PANE --source recent)"
# herdr reports agy ready while it still shows a start-up screen, drawn a moment later (agy 1.5.23, live 4 Dec):
# - "Terms of Service & Data Use" (first start; Enter there TOGGLES the data-sharing box): a consent for the account
#   owner to give once, by hand, never clicked through here: launch stops before the prompt is typed into it;
# - "Do you trust the contents of this project?" (a new folder; "Yes, I trust this folder" preselected): the bot chose
#   the folder for this worker, so launch confirms it (as launch-cc.sh does for Claude Code).
# Watched until agy's input box ("? for shortcuts") shows, at most ~15 s.
i=0
while [ $i -lt 15 ]; do
  SCREEN=$(herdr pane read "$PANE" --source visible --lines 40 2>/dev/null || true)
  case $SCREEN in
    *'Terms of Service & Data Use'*)
      fail "agy shows its Terms of Service & Data Use screen in pane $PANE: the account owner accepts it once by hand (run agy in a terminal), then launch again (tab $TAB left open)" ;;
    *'trust the contents of this project'*)
      printf '%s\n' "$SCREEN" | grep -q '> Yes, I trust this folder' || fail "agy's folder trust question in pane $PANE has no preselected Yes (tab $TAB left open)"
      herdr pane send-keys "$PANE" enter >/dev/null || fail "cannot answer agy's folder trust question in pane $PANE"
      sleep 2 ;;
    *'? for shortcuts'*) break ;;
    *) sleep 1 ;;
  esac
  i=$((i + 1))
done
# No session file: agy keeps its conversations in SQLite, so stall checks read the pane (server/worker-errors.ts).
# TODO: an agy-specific stall reader (API errors from agy.log or its conversation db) instead of the pane fallback.
SESSION_FILE=

# agy's conversation id, from its log ("Created conversation <uuid>"): the last one, waiting up to 15 s.
agy_conversation() {
  i=0
  while [ $i -lt 15 ]; do
    id=$(grep -oE 'Created conversation [0-9a-f-]{36}' "$AGY_LOG" 2>/dev/null | tail -n 1 | sed 's/^Created conversation //')
    [ -z "$id" ] || { printf '%s' "$id"; return 0; }
    sleep 1
    i=$((i + 1))
  done
  return 0
}
