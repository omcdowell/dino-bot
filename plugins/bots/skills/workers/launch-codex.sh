# Sourced by launch.sh for --engine codex (not run on its own): starts the interactive Codex CLI (`codex`,
# unmodified, on its own ChatGPT/OpenAI sign-in) in $PANE through herdr's codex kind.
# In: NAME BRIEF CWD PANE TAB MODEL, launch.sh's fail() and get(). Out: SESSION_FILE (empty), MODEL, EFFORT.
CODEX_BIN=${CODEX_BIN:-}
[ -n "$CODEX_BIN" ] || [ ! -x "$HOME/.local/bin/codex" ] || CODEX_BIN=$HOME/.local/bin/codex
[ -n "$CODEX_BIN" ] || CODEX_BIN=$(command -v codex 2>/dev/null || true)
[ -n "$CODEX_BIN" ] && [ -x "$CODEX_BIN" ] || fail "codex (OpenAI Codex) is not on PATH or in ~/.local/bin; install it, or use --engine pi|cc|agy"
CODEX_BINDIR=$(cd "$(dirname "$CODEX_BIN")" && pwd)

EFFORT=${CODEX_WORKER_EFFORT:-}
M=${CODEX_WORKER_MODEL:-}
if [ -z "$M" ]; then
  case $MODEL in
    codex/* | openai-codex/* | gpt-* | o[1-9]*) M=$MODEL ;;
    '') ;;
    *) echo "launch: worker model $MODEL is not a codex model; codex uses its default (set CODEX_WORKER_MODEL)" >&2 ;;
  esac
fi
M=${M#codex/}
M=${M#openai-codex/}
case $M in *:*) [ -n "$EFFORT" ] || EFFORT=${M##*:}; M=${M%%:*} ;; esac
MODEL=$M
if [ -n "$EFFORT" ]; then
  case $EFFORT in low | medium | high | xhigh | max | ultra | persistent) ;; *) fail "codex effort must be low, medium, high, xhigh, max, ultra or persistent (got $EFFORT)" ;; esac
fi

Q=$(printf '%s' "$CODEX_BINDIR" | sed "s/'/'\\\\''/g")
herdr pane run "$PANE" "export PATH='$Q':\"\$HOME/.local/bin:\$PATH\"; [ -z \"\${PASEO_HOME:-}\" ] || unset PASEO_HOST" >/dev/null ||
  fail "cannot set PATH in pane $PANE"
sleep 1

set -- --dangerously-bypass-approvals-and-sandbox
[ -z "$MODEL" ] || set -- "$@" --model "$MODEL"
[ -z "$EFFORT" ] || set -- "$@" -c "model_reasoning_effort=\"$EFFORT\""
OUT=$(herdr agent start "$NAME" --kind codex --pane "$PANE" --timeout 60000 -- "$@") ||
  fail "codex did not start in pane $PANE (tab $TAB left open to inspect: herdr pane read $PANE --source recent)"
SESSION_FILE=
