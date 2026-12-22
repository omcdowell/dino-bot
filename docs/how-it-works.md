# How the installer works

One command on your Mac or Linux computer installs everything, then prints a QR code for the
DinoBot app.

```sh
curl -fsSL https://omcdowell.github.io/dino-bot/install | sh
```

Product names live in one place, `lib/product.json`: display name **DinoBot**, command and folder id
`dinobot`, Expo project `@dino-bot/dino-bot`, release repo `omcdowell/dino-bot`. The pairing link
scheme comes from the name (`dinobot://pair`), as in the app.

## What happens

| Step | Who | Notes |
|---|---|---|
| download one prebuilt tarball | `install.sh` | Node, daemon (a modified Paseo), pi, OptChat, bots plugin, herdr. No `npm install`. Flaky networks: short connect timeouts, a stalled transfer is dropped and retried, up to 6 tries each resuming where the last stopped; a download that still fails keeps its part, and running the same command again carries on from there. |
| "What should your bots call you?" | `install.sh`, during the download | First install only; pre-filled from the OS account (`id -F` / GECOS). Running the install command again keeps the saved name. |
| detect sign-ins, Tailscale, addresses | wizard | pi `auth.json`, `*_API_KEY` env, Codex CLI login (pre-selects ChatGPT; never copied: refresh-token rotation). |
| write config | wizard | Own `PASEO_HOME` (`~/.dinobot/paseo`), relay off, listens on the **tailnet address only** (`<tailnet IP>:<free port from 6767>`), password in `~/.dinobot/daemon.env` (600). `~/bots/.settings.json` with your name, escalation target and default model. |
| starter coordinator bot | wizard | On by default; untick it in the extras checklist (it moves to `~/bots/.trash`). |
| start services | wizard | systemd user units (+ linger, never sudo) or launchd agents; no systemd (or `--service none`): detached processes. See [Linux](linux.md). |
| Tailscale check | wizard | **Required.** Missing, off or logged out: setup stops before starting anything, prints the steps for your OS and the command to finish. No LAN mode. |
| **QR** | wizard | Printed once the daemon **accepts app connections**, so the first connect works. After it, only what needs you (the PATH line, missing `git`/`bzip2` on Linux, a sleeping laptop) and the done line; addresses, timings and details with `setup --verbose` (and in `~/.dinobot/state.json`). The direct offer `dinobot://pair/#offer=…` carries one address, the tailnet IP (no MagicDNS name: with both, the phone switched routes under load and each switch remounted the bots screen), the password and the daemon key; the app sends the password only inside the end-to-end encrypted channel keyed to that key. |
| sign-in | wizard or phone | Only if nothing was found. pi's own device-code / paste-code logins or an API key. The Claude login is labelled "billed as extra usage". |
| extras | wizard | One checklist: starter bot [x], import past chats [ ] with an estimate. The wizard only stages it; the bots plugin (`server/import-owner.ts`) runs it in the background, goes on after a limit or a restart, and switches the bot to it when it is built and the bot is idle. |
| herdr for workers | services | Its own session `paseo-bots` (`dinobot-herdr.service`) and a daily cleanup timer. |

Model choice is never asked: each subscription has a default (pi-optchat `src/model-defaults.ts`).

The setup order is one constant, `lib/flow.mjs SETUP_FLOW`: sign-in and chat import happen on the
phone by default; `"terminal"` moves them back into the wizard, and `setup --signin-here` does it
for one run. At a terminal, setup shows the Tailscale steps and carries on by itself once Tailscale
is up (20 minute limit).

## Commands

`dinobot setup [--verbose] | pair [--link] | status | doctor [--json] | update [--check] [--tarball F|--url U] | start | stop | uninstall [--yes] | uninstall --purge [--yes] | import-status | herdr-gc | claude-code install-cli`

`dinobot` alone (or `dinobot help`) lists the commands; setup runs only as `dinobot setup`.

**To update, run `dinobot update`** (or the install command again; both keep sign-ins, pairing and
bots). It first checks there is room on the disk, and before it restarts the daemon it waits (up to 20
minutes) until no bot is mid-turn, so no reply is cut off; `dinobot update --now` does not wait.
Claude Code bots on the SDK start afresh with the daemon; those on the TUI start their terminals again on the new version once each is idle. `dinobot uninstall` is not a step of updating: it removes the sign-ins and the pairing (the
phone scans a new code after a reinstall), so it says so and asks first.

On Windows (WSL 2, [untested](windows.md)) also `wsl-autostart [--off]`.

Push notifications and Live Activities are off unless you turn them on with
`dinobot push enable` (they need an iPhone app you build with your own Apple developer account):
`push [status] | enable | disable | test`, see [Live Activities and push](live-activities.md).

- `doctor`: install, daemon service/listening/ready/password, herdr session, cleanup timer,
  sign-ins, `auth.json` mode, Claude Code (optional: installed, logged in), Tailscale, listen address, reach every QR address, macOS developer
  tools, versions. A plain `fix:` line under each problem; exit 1 on any FAIL.
- `update`: compares the release's `.sha256` with the installed build first (up to date: nothing
  is downloaded), else download (progress line; resumes after a dropped connection, also in the
  next `update`) + sha256 + signature check, unpack beside the app, swap, then the **new**
  version's post-update step (`dinobot post-update`: wrappers, service files, the `~/.local/bin`
  link, saved settings), restart the daemon only (workers keep running). It rolls back if that
  step fails or the daemon does not become ready. Prints old -> new version. Config, password,
  bots and sign-ins are untouched. `DINOBOT_RELEASE=<tag>` picks one release instead of the latest.
- `pair --link` prints the pairing link (for "Paste pairing link" in the desktop app).
- `claude-code install-cli` installs the `claude` CLI with Anthropic's own native installer
  (`curl -fsSL https://claude.ai/install.sh | bash`, as you, no sudo; it lands in `~/.local/bin`),
  then prints the login step. The app's "Install Claude Code" button runs the same installer and
  then starts the Claude Code login by itself. DinoBot never ships the Claude Code binary.
- Before each daemon start, `~/.dinobot/logs` drops dated daemon logs older than 14 days. Images and
  files sent in chats are **kept forever**. To prune them, set `"retention": {"mediaDays": 90}` (any
  positive number of days) in `~/.dinobot/config.json`: originals and uploads older than that then go
  at the next start; thumbnails stay, so chats still show a preview. `logDays` sets the log age (0 = keep).

Flags: `--yes` (defaults, no questions), `--answers '{"extras":"coordinator"}'`,
`--service systemd|launchd|none`, `--port`, `--no-herdr`, `--verbose`. `DINOBOT_PORT` picks the port.
`DINOBOT_TAILNET_ADDRESS=<ip>[,<name>]` gives the Tailscale address to listen on instead of asking
a Tailscale CLI (a Mac shared with your Tailscale account). `DINOBOT_TAILSCALE_BIN` /
`DINOBOT_TAILSCALE_SOCKET` pick the Tailscale CLI and its daemon's socket (a userspace tailscaled of
your own: the daemon then listens on `127.0.0.1` with `PASEO_TRUST_LOOPBACK=false`, so connections
from `127.0.0.1` must also be end-to-end encrypted unless they carry the daemon's local credential).
Those four are saved in `~/.config/dinobot/install.env` (mode 600) once setup has worked with them,
and every later `dinobot` command and reinstall reads them (the environment wins); plain
`uninstall` keeps the file, `uninstall --purge` deletes it. See [Two people on one Mac](shared-mac.md).

## pi

DinoBot has its own pi folder, `~/.dinobot/pi` (sign-ins, settings, packages). The daemon, every bot
and the herdr workers use it (`PI_CODING_AGENT_DIR`), so one sign-in covers all of them. An existing
`~/.pi` is never written: API keys found there are copied in; OAuth logins are not (token rotation)
and only pre-select that provider. Default package: `npm:pi-web-access`, bundled in the tarball.

A provider plugin that replaces pi's `anthropic` provider is detected generically
(`lib/provider-overrides.mjs`); the Claude login then reads "your plan, via <the plugin's own name>"
(unofficial) instead of EXTRA USAGE. The tarball also carries npm (so pi can install provider
plugins on a Mac without npm) and pinned rg/fd (pi's tools).

## Bots on Claude Code

A bot can run on your own Claude Code login (`claude auth login`, a Pro or Max plan) instead of pi. Its turns are
then billed to that plan, not as extra usage. It is still an OptChat bot with the same memory, AGENTS.md, chat, DMs
and rooms. Only the engine differs.

- **Which bots.** When setup chose no pi model and Claude Code is logged in with a plan, new bot chats start on
  Claude Code. One bot can also ask for it in its `.bot.json`: `"chat": {"provider": "optchat-cc"}` (or
  `optchat-cc/sonnet`).
- **How it runs.** By default the bot's Claude Code runs on the Claude Agent SDK inside the daemon: one long-lived
  session per bot, on the same `claude` and the same Claude login (or proxy) as the TUI. The other runtime is the
  ordinary interactive TUI in a herdr tab `cc-<bot>` (workspace `bots` of DinoBot's herdr session). Both are started
  by the same script as Claude Code workers (`skills/workers/launch-cc.sh`), with the same model, tools, settings and
  config folder. Three Claude Code mods from the bots plugin (`claude-code/`) do the rest:
  - after each turn they swap the context for the OptChat memory view;
  - they give Claude Code OptChat's prompt and `zoom`/`date`/`search_memory`;
  - they deliver your messages without keystrokes;
  - they run the memory's summaries with Claude Code's own `$.model.complete`, on the same login.

  On the SDK, messages go as data and are acknowledged by id. A tool call the bot's settings do not allow asks you in
  the app (Allow / Deny), and the daemon starts OptChat's compaction after each turn. A daemon restart starts each
  bot's session afresh, with the memory view on its first prompt; a turn running at that moment is cut off.
- **Which runtime.** `"cc": {"runtime": "tui"}` (or `"sdk"`) in a bot's `.bot.json`, else the daemon's env
  `DINOBOT_CC_RUNTIME` (`sdk` or `tui`), else `sdk`. A change applies at the next daemon restart (or, for one bot,
  once it is idle). A TUI left running when a bot moves to the SDK is closed once it is idle.
- **The Claude Agent SDK is not shipped.** It is Anthropic's proprietary package, so DinoBot fetches
  `@anthropic-ai/claude-agent-sdk` from the npm registry (`DINOBOT_NPM_REGISTRY` to use another) when the first
  Claude Code bot starts. The download is checked against npm's sha512 hash and kept in `~/.dinobot/claude-agent-sdk/`.
  Only the JS package is fetched, never its bundled Claude Code binary. `dinobot doctor` shows the runtime and the
  SDK version on its "Claude Code runtime" line.
- **The memory.** It lives in the daemon (the bots plugin), which uses OptChat's own code and its profile lock. A
  profile is used by a pi chat or a Claude Code chat, never both at once. The mods reach it on `127.0.0.1` with a
  per-bot token kept in `~/bots/.cc/<bot>/` (mode 600).
- **DinoBot never handles your Claude token.** DinoBot makes no API calls of its own and has no proxy: Claude Code
  does the calls (the SDK runs it in its stream-JSON mode). The bot's env drops any `ANTHROPIC_*` variables, so
  Claude Code uses the login and never an API key. `DINOBOT_CLAUDE_CONFIG_DIR` picks another Claude Code
  config folder, as on the Claude Code card.
- **Your own Anthropic API proxy (opt-in).** A bot's `.bot.json` can say `"cc": {"baseUrl": "https://…"}` (and
  `"authToken"`, default `proxy`), or the daemon's env `DINOBOT_CC_BASE_URL` (and `DINOBOT_CC_AUTH_TOKEN`) can set it
  for every Claude Code bot. The TUI then gets only that route as `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN`, with
  its own config folder (`~/bots/.cc/<bot>/claude-config`, no login in it), so the proxy, not a Claude login, is
  used. The proxy must hold the login. Unset (the default), nothing changes.
- **Tools.** Read, Edit, Write, Bash, Grep, Glob, WebSearch, WebFetch and OptChat's `zoom`/`date`/`search_memory`.
  No AskUserQuestion (it would hold the TUI): the bot asks in its reply. A permission prompt or question held in the
  bot's terminal shows as a card in the app (with a push); it is answered in the terminal.
- **Rooms.** Room mode is pi-optchat's, so a Claude Code bot's room seat runs on pi, on the bot's own Claude model
  through pi's Anthropic sign-in. Without that sign-in the room says the bot could not answer, and why.
- **Prompt.** The system prompt is OptChat's only (the view mod drops Claude Code's own sections). Unlike a pi bot, no
  AGENTS.md/CLAUDE.md from the folder or its parents and no pi package skills are added; the prompt lists the bots
  plugin's skills, the bot's own and the policy's globals (`server/cc/skills.ts`).
- **Limits.**
  - Team and Enterprise logins switch Claude Code mods off, so OptChat cannot run there.
  - On the SDK there is no terminal to look at; `DINOBOT_CC_RUNTIME=tui` and a daemon restart bring the TUIs back.
  - Answer text and thinking stream. A Bash command's output shows while it runs: Claude Code mods have no progress
    hook, so the view mod reads the output file Claude Code keeps for a running command (its temp folder's
    `tasks/<id>.output`) about once a second. Other tools show their result when they end.
  - Slash commands as on a pi bot: `/skill:<name>` (each skill in the bot's prompt) sends pi's skill message, and
    `/compact` gets OptChat's note (it compacts after every turn). `/optchat` and the commands of pi's own packages
    are pi's. No rewind or session list.
  - A reopened chat's history shows messages and tool calls, not thinking.
  - Images typed into the TUI are not kept (those sent from the app are).

## Idle engines

A bot's engine process (Claude Code on the SDK or in its TUI, `agy acp`, `codex app-server`, pi) stops once the bot has been idle for
15 minutes, and starts again with its next message. The chat stays open and shows nothing; the next answer takes a
few seconds longer to start. Nothing is lost: the memory, the inbox and the chat history live in the daemon, Claude
Code on the SDK and pi resume the same session, and every turn gets the memory's view.

- **When.** Only with nothing under way: no turn, no message queued or being delivered, no permission or question
  waiting, no compaction, and on the SDK no background task (a process under Claude Code). A busy engine is asked
  again a minute later.
- **Opening a chat** no longer starts a Claude Code bot's engine; its first message does (or a message left in its
  inbox).
- **Setting.** `engines.idleMinutes` in config.json (`dinobot config set engines.idleMinutes 30`; written to the
  daemon's env as `DINOBOT_ENGINE_IDLE_MINUTES`): the minutes (default 15, past the prompt cache's life, so a stop
  costs no cache). `0` (the variable also takes `never`) is the rollback: engines run until the daemon stops, as
  before. A change applies at the next daemon restart.

## Odd corners

- herdr: if herdr's socket path under HOME would not fit a unix socket (HOME longer than about 56
  characters), `~/.dinobot/bin/herdr` points its sockets at `$XDG_RUNTIME_DIR` (Linux) or the
  per-user temp folder (macOS).
- macOS: a `~/.dinobot/bin/git` guard (first on the daemon's PATH) avoids the "install developer
  tools" dialog on a fresh Mac.
- Sign-in: Codex uses a device code and Claude a copy code (never a localhost browser callback).
- Services use `Restart=always`.
