# Build and test

```sh
build/build-tarball.sh                         # -> dist/dinobot-<os>-<arch>.tar.gz and .tar.zst (+ .sha256 each, stamped dist/install.sh)
HERDR_BIN=<mac herdr> build/build-tarball.sh --target darwin-arm64   # cross-assembled on Linux
npm test                                       # = node --test test/*.test.mjs: unit + install.sh tests (temp dirs inside the repo)
test/e2e-temp-home.sh found|nosignin|tty|longhome|notailscale        # throwaway HOME (UPDATE=1: real update too)
test/run-mac-e2e.sh                            # copies to a Mac (ssh host "mac"), installs in /tmp under launchd, removes all
```

`test/public-tree.test.mjs` fails if the repo would not be fit to publish: a friend-test page
(`FRIEND-SETUP.md`), a Tailscale address outside the test blocks, or this computer's own tailnet
addresses, host name or home path (`build/public-check.mjs`; extra private patterns can be kept
outside the repo in `~/.config/dinobot/private-patterns.txt`).

## A second daemon beside an install

To try a change against a running install, start a lab daemon with `scripts/lab-daemon.sh`, not by
hand:

```sh
scripts/lab-daemon.sh start <lab dir> <port>   # PASEO_HOME=<lab>/paseo, DINOBOT_HOME=<lab>/dinobot, 127.0.0.1:<port>
scripts/lab-daemon.sh stop <lab dir>
```

It runs `paseo daemon start --home <lab>/paseo` (which detaches by itself: no `setsid`, no pid
file) with `PASEO_OWNER_PID` set to its caller: the agent process for an agent's tool call, the
shell for a terminal pane, or `LAB_OWNER_PID` if you set it. The supervisor polls that pid and
shuts down once it is gone, so a lab daemon never outlives the worker that started it, even when
the worker is SIGKILLed or its pane closed. Setting `DINOBOT_HOME` matters too: without it the
lab daemon runs the install's bots and fires its schedules (two `setsid` lab daemons did, for
two weeks, in December).

The commands in an install's `bin/` (`paseo`, `bot-dm`, `bot-restart`, ...) always reach that install,
so they work from an empty shell. In a shell whose `PASEO_HOME` or `PASEO_HOST` is another daemon's, `paseo`
refuses every command (exit 2) until you say which daemon you mean: `paseo ... --home <lab>/paseo` or
`--host 127.0.0.1:<port>` for a lab daemon (or run the checkout's CLI). `localhost` and the tailnet
name or address, with the install's own port, are not another daemon's. The other commands still
reach their own install. The lab's own agents get `<lab>/bin` first on PATH, for `bot-dm`, `bot-room` and `bot-worker`.

Test daemons follow the same rule. The Playwright and Vitest helpers set `PASEO_OWNER_PID` and
listen on 127.0.0.1. `test/e2e-*.sh` source `test/e2e-owner.sh`: it stops what the script
started by recorded process group, from the `EXIT`/`INT`/`TERM`/`HUP` traps and from a detached
reaper that waits for the script's pid, because no trap runs on SIGKILL and the install's
daemon and herdr server run in sessions of their own. Never stop them with `pkill -f`: the
supervisor and worker rename themselves (`Paseo Supervisor`, `Paseo Daemon`).

## Layout

| Path | What |
|---|---|
| `install.sh` | the one-line installer (downloads, verifies, unpacks, starts the wizard) |
| `lib/` | the wizard and the `dinobot` command (`cli.mjs`, `flow.mjs`, `service.mjs`, `update.mjs`, …) |
| `lib/product.json`, `lib/signing.json` | product names; release signing |
| `lib/phone-signin.mjs` | phone onboarding, host side (loaded by the bots plugin through `DINOBOT_HOME`) |
| `build/` | tarball build, CI build, notices, preflight, publish |
| `addons/paseo-apns/` | the optional push add-on (plugin id `apns`), files only; shipped off, `dinobot push enable` turns it on (`lib/push.mjs`, [Live Activities and push](live-activities.md)) |
| `test/` | `node --test` suites and end-to-end scripts |
| `demo/` | end-to-end demo kit (not part of the published repo) |

## Tarball guard

`build/private-guard.sh` refuses a tarball that names a private part anywhere (README files, docs and
node_modules included). The names are not in this repo: they come from `DINOBOT_PRIVATE_GUARD` (a CI
secret) or `~/.config/dinobot/private-guard.txt`. Without patterns it warns and passes, except under
`build/preflight-release.sh`, which requires them.

## A second daemon beside an install (lab, e2e)

A dev or test daemon that loads the bots plugin on the same machine as an install must get its own
`DINOBOT_HOME` (and `PASEO_HOME`), or a throwaway `HOME`. Without it, it would fall back to the real
`~/.dinobot` and run the install's bot schedules with its own environment. The plugin refuses that
case: with `DINOBOT_HOME` unset and `PASEO_HOME` not `<DINOBOT_HOME>/paseo`, it runs no schedules and
says so once in its log. Among daemons allowed to run them, only the holder of
`data/schedules/.state/owner.lock` does, and each slot is claimed atomically, so a slot never fires
twice (`plugins/bots/server/schedules/owner.ts`).
