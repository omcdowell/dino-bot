#!/usr/bin/env bash
# End-to-end for packs (J1): install from the built tarball into a throwaway HOME under ~/scratch
# (never the live setup) with pi left out of core, then start a pi agent: the daemon's `pi` fetches
# the pi pack from the release folder, and the agent answers. The model is test/e2e-stub-llm.py
# (an OpenAI-compatible stand-in on 127.0.0.1), so no key or network is needed.
#
#   test/e2e-packs.sh            (KEEP=1 keeps the temp HOME; E2E_PORT, default 6793)
#
# Expects dist/ from build/build-tarball.sh with the default packs (pi not in core). With a build
# made with CORE_PACKS=pi (or all) it checks the rollback instead: pi is there, nothing downloaded.
set -euo pipefail
HERE=$(cd "$(dirname "$0")/.." && pwd)
PRODUCT_ID=$(node -p "require('$HERE/lib/product.json').id")
E2E=$(cd "$HERE/.." && pwd)/e2e/packs
case "$(uname -m)" in x86_64|amd64) ARCH=x64 ;; *) ARCH=arm64 ;; esac
OS=$(uname -s | tr '[:upper:]' '[:lower:]')
TAR=$HERE/dist/$PRODUCT_ID-$OS-$ARCH.tar.gz
test -f "$TAR" || { echo "no $TAR: run build/build-tarball.sh"; exit 1; }
rm -rf "$E2E"; mkdir -p "$E2E/www"
HOMEDIR=$E2E/home; mkdir -p "$HOMEDIR"
E2E_PORT=${E2E_PORT:-6793}
APP=$HOMEDIR/.$PRODUCT_ID/app
free_port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])'; }
SRV_PORT=$(free_port); LLM_PORT=$(free_port)

ln -sf "$TAR" "$TAR.sha256" "$E2E/www/"
ZTAR=${TAR%.gz}.zst; [ -f "$ZTAR" ] && ln -sf "$ZTAR" "$ZTAR.sha256" "$E2E/www/"
for p in "$HERE/dist/$PRODUCT_ID-$OS-$ARCH"-pack-*.tar.zst; do [ -f "$p" ] && ln -sf "$p" "$p.sha256" "$E2E/www/"; done
cleanup() {
  env -i HOME="$HOMEDIR" PATH=/usr/bin:/bin "$HOMEDIR/.$PRODUCT_ID/bin/$PRODUCT_ID" stop >/dev/null 2>&1 || true
  # Whatever `stop` left, by recorded process group (never by command-line match): e2e-owner.sh.
  e2e_reap
  HSD=$(node -p "require('$HOMEDIR/.$PRODUCT_ID/state.json').herdrSocketDir || ''" 2>/dev/null || true)
  [ -n "$HSD" ] && rm -rf "$HSD"
  [ "${KEEP:-0}" = 1 ] || rm -rf "$HOMEDIR" "$E2E/www"
}
# The daemon, herdr, the release server and the stub model stop with this script, however it ends.
. "$HERE/test/e2e-owner.sh"
e2e_owner_init "$HOMEDIR" "$HOMEDIR/.$PRODUCT_ID/pids.json" cleanup "$E2E/owner.log"
python3 -m http.server "$SRV_PORT" --bind 127.0.0.1 --directory "$E2E/www" >"$E2E/http.log" 2>&1 &
e2e_own $!
REPLY="Hello from the stub model (e2e-packs)"
python3 -I "$HERE/test/e2e-stub-llm.py" "$LLM_PORT" "$REPLY" 2>"$E2E/llm.log" &
e2e_own $!
wait_for() { # wait_for <seconds> <command...>: poll for a definite condition
  local end=$(( $(date +%s) + $1 )); shift
  until "$@" >/dev/null 2>&1; do [ "$(date +%s)" -ge "$end" ] && return 1; sleep 0.2; done
}
wait_for 10 curl -sf "http://127.0.0.1:$SRV_PORT/" || { echo "FAIL release server"; exit 1; }
wait_for 10 curl -sf "http://127.0.0.1:$LLM_PORT/v1/models" || { echo "FAIL stub model"; exit 1; }

CORE=$(tar -xOzf "$TAR" --wildcards '*/MANIFEST.json' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log((JSON.parse(s).corePacks||['all']).join(',')||'none'))")
PI_IN_CORE=0; case ",$CORE," in *,pi,*|*,all,*) PI_IN_CORE=1 ;; esac
echo "== release folder: $(cd "$E2E/www" && ls | grep -v sha256 | tr '\n' ' ')"
echo "== core tarball $(du -hL "$TAR" | cut -f1) (.gz)$([ -f "$ZTAR" ] && echo ", $(du -hL "$ZTAR" | cut -f1) (.zst)"); packs kept in core: $CORE"

BASE_ENV=(HOME="$HOMEDIR" USER="$USER" LOGNAME="$USER" PATH=/usr/bin:/bin TERM=dumb DINOBOT_ALLOW_UNSIGNED=1 DINOBOT_NAME="Test User" DINOBOT_BASE_URL="http://127.0.0.1:$SRV_PORT" PASEO_OWNER_PID=$$ ${XDG_RUNTIME_DIR:+XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR})
echo "== install (J1) over http://127.0.0.1:$SRV_PORT"
t0=$(date +%s)
env -i "${BASE_ENV[@]}" OPENROUTER_API_KEY=sk-or-fake-e2e sh "$HERE/dist/install.sh" --service none --port "$E2E_PORT" --answers '{"extras":"coordinator"}' >"$E2E/install.log" 2>&1 || { tail -30 "$E2E/install.log"; echo "FAIL install"; exit 1; }
echo "   install took $(( $(date +%s) - t0 )) s; last lines:"
sed -e 's/\x1b\[[0-9;]*m//g' "$E2E/install.log" | grep -v '█\|▀\|▄\|^\s*$' | tail -4 | sed 's/^/   | /'
fails=0
ok() { echo "ok   $*"; }
bad() { echo "FAIL $*"; fails=$((fails + 1)); }
GETS() { grep -cE "\"GET /[^ ]*-pack-$1\.tar\.zst " "$E2E/http.log" || true; }

BW=(env -i HOME="$HOMEDIR" PATH=/usr/bin:/bin DINOBOT_ALLOW_UNSIGNED=1 PASEO_OWNER_PID=$$ ${XDG_RUNTIME_DIR:+XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR} "$HOMEDIR/.$PRODUCT_ID/bin/$PRODUCT_ID")
echo "== du of the installed app: $(du -sh "$APP" | cut -f1)"
echo "== $PRODUCT_ID pack list (after install)"
"${BW[@]}" pack list | sed 's/^/   | /'
if [ "$PI_IN_CORE" = 1 ]; then
  test -f "$APP/pi/dist/bundle/cli.js" && ok "pi in core: installed with the app" || bad "pi missing though in core"
else
  test -e "$APP/pi" && bad "app/pi exists after install (should be a pack)" || ok "installed without pi (app/pi absent)"
  [ "$(GETS pi)" = 0 ] && ok "install did not download the pi pack" || bad "install downloaded the pi pack"
fi
if test -e "$APP/daemon/node_modules/typescript"; then
  # The rollback layout (CORE_PACKS=all PREBUILD_PLUGINS=0): the daemon compiles the plugin itself.
  echo "   (compiler in core; prebuilt bots plugin: $(test -f "$APP/bots/dist/paseo-plugin.build.json" && echo yes || echo no))"
else
  ok "no TypeScript/esbuild in the app (compiler pack not fetched)"
  test -f "$APP/bots/dist/paseo-plugin.build.json" && ok "bots plugin prebuilt in the tarball" || bad "no prebuilt bots plugin, and no compiler in core"
fi

PW=$(sed -n 's/^PASEO_PASSWORD=//p' "$HOMEDIR/.$PRODUCT_ID/daemon.env")
PASEO=(env -i HOME="$HOMEDIR" PATH=/usr/bin:/bin PASEO_PASSWORD="$PW" "$HOMEDIR/.$PRODUCT_ID/bin/paseo")
FIRST=$(node -p "require('$HOMEDIR/.$PRODUCT_ID/state.json').endpoints[0]")
grep -q 'PASEO_PACK_COMMAND=' "$HOMEDIR/.$PRODUCT_ID/daemon.env" && ok "daemon.env has PASEO_PACK_COMMAND" || bad "PASEO_PACK_COMMAND missing"

# Plugin loads from the prebuilt bundle (no compiler pack); the log names the source.
LOG=$HOMEDIR/.$PRODUCT_ID/logs/daemon.log
if wait_for 60 grep -qiE 'plugin.*bots.*(loaded|ready|started)|bots.*plugin.*(loaded|ready|started)' "$LOG"; then
  ok "bots plugin loaded: $(grep -iE 'plugin.*bots|bots.*plugin' "$LOG" | grep -iE 'loaded|ready|started|prebuilt' | tail -1 | cut -c1-160)"
else bad "bots plugin did not load: $(grep -i 'plugin' "$LOG" | tail -3 | cut -c1-200)"; fi
[ "$(GETS compiler)" = 0 ] && ok "compiler pack not downloaded" || bad "compiler pack was downloaded"
# Web UI (served as .br only; a client without brotli gets it decompressed).
WEBPORT=$(node -p "require('$HOMEDIR/.$PRODUCT_ID/state.json').port")
code=$(curl -s -o "$E2E/index.html" -w '%{http_code}' "http://127.0.0.1:$WEBPORT/" || true)
[ "$code" = 200 ] && grep -qi '<html' "$E2E/index.html" && ok "web UI index served (HTTP $code)" || echo "   web UI / answered HTTP $code (may need auth; checked by web-ui.test.ts)"

# The daemon has warmed its model lists by now (optchat included): that must not fetch pi.
wait_for 60 grep -q 'Speech provider reconciliation completed' "$LOG" || true
if [ "$PI_IN_CORE" = 0 ]; then
  [ "$(GETS pi)" = 0 ] && ok "daemon start (model lists warmed) did not download the pi pack" || bad "daemon start downloaded the pi pack"
fi
grep -q 'Voice pack unavailable' "$LOG" && bad "voice pack fetched but not loadable: $(grep 'Voice pack unavailable' "$LOG" | grep -o '"message":"[^"]*"' | head -1)" || ok "local speech found the voice pack (no 'Voice pack unavailable')"

BOTS="$HOMEDIR/.$PRODUCT_ID/data/bots"
BOT=$(ls "$BOTS" | head -1)
echo "== pick the pi bot '$BOT': paseo run --provider optchat/e2e/stub --cwd ~/.$PRODUCT_ID/data/bots/$BOT"
mkdir -p "$HOMEDIR/.$PRODUCT_ID/pi"
cat >"$HOMEDIR/.$PRODUCT_ID/pi/models.json" <<JSON
{"providers":{"e2e":{"baseUrl":"http://127.0.0.1:$LLM_PORT/v1","api":"openai-completions","apiKey":"e2e","models":[{"id":"stub","name":"E2E stub"}]}}}
JSON
# "Choose models" for the bot, as the app does after a non-interactive install.
PROFILE=$(cat "$BOTS/$BOT/.optchat-profile")
mkdir -p "$HOMEDIR/.optchat/profiles/$PROFILE"
echo '{"compactor":{"provider":"e2e","model":"stub","thinking":"off"},"subagent":{"provider":"e2e","model":"stub","thinking":"off"}}' >"$HOMEDIR/.optchat/profiles/$PROFILE/config.json"
t0=$(date +%s)
set +e
"${PASEO[@]}" --host "$FIRST" run --provider optchat/e2e/stub --cwd "$BOTS/$BOT" --title e2e-packs --wait-timeout 5m --json "Say hello" >"$E2E/run.json" 2>"$E2E/run.err"; RC=$?
set -e
echo "   paseo run exit $RC after $(( $(date +%s) - t0 )) s"
AID=$(node -e "try{const j=JSON.parse(require('fs').readFileSync('$E2E/run.json','utf8'));console.log(j.agentId||j.id||j.agent?.id||'')}catch{console.log('')}")
[ -n "$AID" ] || AID=$("${PASEO[@]}" --host "$FIRST" ls -a --json 2>/dev/null | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const a=JSON.parse(s);const x=(a.agents||a).find(x=>/e2e-packs/.test(x.title||x.name||''));console.log(x?.id||'')})")
echo "   agent $AID"
grep -q '"status": "completed"' "$E2E/run.json" && ok "paseo run: the agent completed" || bad "paseo run status: $(grep -o '"status": "[a-z]*"' "$E2E/run.json")"
"${PASEO[@]}" --host "$FIRST" logs "$AID" >"$E2E/logs.txt" 2>&1 || true
sed 's/^/   | /' "$E2E/logs.txt" | tail -12
grep -q "$REPLY" "$E2E/logs.txt" "$E2E/run.json" && ok "the pi agent replied (\"$REPLY\")" || { bad "no reply; run stderr: $(tail -5 "$E2E/run.err" | tr '\n' ' ')"; }
grep -q 'stub-llm request' "$E2E/llm.log" && ok "the reply came from the stub model ($(grep -c 'stub-llm request' "$E2E/llm.log") request(s))" || bad "stub model never called"
if [ "$PI_IN_CORE" = 1 ]; then
  [ "$(GETS pi)" = 0 ] && ok "rollback: pi in core, no pack downloaded" || bad "pi pack downloaded though in core"
else
  [ "$(GETS pi)" = 1 ] && ok "the pi pack was downloaded once, on first use" || bad "pi pack downloads: $(GETS pi)"
  test -f "$APP/pi/dist/bundle/cli.js" && ok "app/pi now present" || bad "app/pi still missing"
fi
echo "== $PRODUCT_ID pack list (after the pi agent)"
"${BW[@]}" pack list | sed 's/^/   | /'
echo "== doctor"
"${BW[@]}" doctor >"$E2E/doctor.txt" 2>&1 || true
grep '^FAIL' "$E2E/doctor.txt" && bad "doctor reported problems" || ok "doctor: no FAIL"
echo "== pack requests seen by the release server"
grep -E '"GET /[^ ]*-pack-' "$E2E/http.log" | sed -e 's/^.*"GET /   GET /' -e 's/ HTTP.*" / /' || echo "   (none)"
[ "$fails" = 0 ] && echo "E2E packs: PASS" || { echo "E2E packs: $fails failure(s)"; exit 1; }
