# Changelog

## v0.1.34

**Updating from v0.1.27 or v0.1.29:** plain `dinobot update` waits 20 minutes and gives up there. Run once:
`PASEO_HOME="$HOME/.dinobot/paseo" dinobot update`. From v0.1.30 on, plain `dinobot update` works.

### Bots

- On a Mac, v0.1.33 could not start workers: the launcher stopped after starting the agent and before sending it the
  task, because macOS's `/bin/sh` read an apostrophe in the text as an opening quote (fix/launch-apostrophe).

## v0.1.33

**Updating from v0.1.27 or v0.1.29:** plain `dinobot update` waits 20 minutes and gives up there. Run once:
`PASEO_HOME="$HOME/.dinobot/paseo" dinobot update`. From v0.1.30 on, plain `dinobot update` works.

App-screen changes reach the desktop app only with its next app update, not with the server update.

### App

- Web and desktop: in a long chat, after a jump to an old message with the markers at the side, a click on another marker
  now goes to that message. Before, the chat could stay where it was or stop at an earlier message
  (fix/outline-second-jump).
- The marker of the message on screen is highlighted after a jump, not another one (fix/outline-second-jump).
- A jump that cannot be done shows an error instead of nothing (fix/outline-second-jump).

## v0.1.32

**Updating from v0.1.27 or v0.1.29:** plain `dinobot update` waits 20 minutes and gives up there. Run once:
`PASEO_HOME="$HOME/.dinobot/paseo" dinobot update`. From v0.1.30 on, plain `dinobot update` works.

App-screen changes reach an iPhone or the desktop app only with the next app build or over-the-air update, not with the
server update.

### App

- A group chat opened just after the app starts is kept on the device, also when it is shown before the server's plugin
  list has arrived. Before, it could be missing after reopening the app without a connection (fix/group-offline).
- A refresh that fails because there is no connection no longer drops the saved copy (fix/group-offline).
- A plugin that is installed again starts from the data saved on the device instead of empty (fix/group-offline).

### Bots

- An older saved copy of a group chat no longer replaces a newer one when the server's plugin list arrives
  (fix/group-offline).

## v0.1.31

**Updating from v0.1.27 or v0.1.29:** plain `dinobot update` waits 20 minutes and gives up there. Run once:
`PASEO_HOME="$HOME/.dinobot/paseo" dinobot update`. From v0.1.30 on, plain `dinobot update` works.

App-screen changes (the App section) reach an iPhone or the desktop app only with the next app build or over-the-air
update, not with the server update.

### Install and update

- A program that this computer refuses to start (EPERM, EACCES, E2BIG) is named, with the reason, and no longer stops
  setup with a bare "spawn EPERM". A blocked Tailscale is called blocked, not "installed but not logged in"; doctor and
  setup's list of missing tools no longer call a refused program "not installed" (fix/run-spawn-refused).
- `dinobot update` and `rollback` wait longer for a restart than the server may take to stop (30 s), so a slow stop is no
  longer read as a failed restart; a call that reaches our own limit says so.
- When the server cannot be started after the swap, `update` and `rollback` put the other version back and give the
  reason. Before, they stopped half-way, on the new version.

### App

- Scrolling up: loading older messages ends with its own request, so it no longer stops before the first message; a page
  lost with its connection is asked for again on the next one; after a jump, the messages before the ones on screen come
  first (fix/loading-older, fix/conn-stall).
- Web and desktop: a jump to a message stays on it when older messages load (fix/conn-stall).
- A menu or sheet asked to close before it had finished opening always closes. Before, it could stay mounted, invisible,
  and take every tap (fix/sheet-stuck).
- A connection that is only slow to answer is no longer dropped as "Connection stalled": the app keeps it until a new one
  has opened (fix/conn-stall).
- For people who build the iPhone app themselves: `ota-preview.sh --unmerged` sends a branch that is not merged yet to
  the newest TestFlight build as a preview. The app names the preview on the home screen and in Settings → About, and
  goes back to its built-in version when the preview does not start twice in a row (feat/ota-unmerged-preview).

### Daemon

- A heartbeat is answered at once, also when the server has a lot to send (fix/conn-stall).
- A Git change made while a project opens is noticed: the branch shown is read again once the project is watched
  (fix/git-watch-gap).

### Build

- Browser tests also run on a Mac, and fetch the old servers they need once, from lock files (fix/mac-browser-tests,
  fix/old-server-fetch). Test runs write less to disk (perf/test-writes).

## v0.1.30

**Updating from v0.1.27 or v0.1.29:** plain `dinobot update` waits 20 minutes and gives up there. Run once:
`PASEO_HOME="$HOME/.dinobot/paseo" dinobot update`. From v0.1.30 on, plain `dinobot update` works.

### Security

- With encryption required (the default), the server answers 426 to plain HTTP from another machine before it looks at
  the password, on every route behind the password and on file downloads; the health check, app updates and web files
  still answer. Phones paired by QR code are not affected. Scripts on other machines that send the password over HTTP
  are refused (fix/http-needs-encryption).
- The app opens no direct connection to another machine without the key from the pairing code, in every build; a server
  added by typing its address may need pairing again by QR code. The public app already did this.
- A secrets folder belongs to one server home: a server refuses to start on another home's folder, removes only its own
  local credential, and writes it back when it is deleted (fix/local-credential-owner).

### Commands

- `dinobot update` and `rollback` no longer wait 20 minutes when no bot is busy. The installed commands (`dinobot`,
  `paseo`, `bot-dm`, `bot-room`, `bot-worker`, `bot-restart`) set their own install's folders, whatever the shell has
  set. `paseo` refuses (exit 2) when the shell's `PASEO_HOME` or `PASEO_HOST` is another server's and neither `--home`
  nor `--host` is given. When it cannot be known who is busy, the wait stops with the reason (fix/update-empty-shell).
- A worker's report that `bot-dm` could not deliver is kept and sent again (fix/local-credential-owner).

### Bots

- A bot's chat opens with its history on every provider and scrolls up to its first message, also after the bot moved
  to another one; older pages are read from the bot's log as they are needed, and search in the chat reaches them
  (fix/history-on-open, fix/history-older, fix/history-pi).
- "Sonnet (latest)" as a summary model: the newest Sonnet of the host's account, never a preview. A bot without a
  summary model of its own follows the host's setting, read at each summary. The name in the app's setup screen comes
  with the next app update (fix/summaries-latest-sonnet).
- Memory summaries by a Claude model run on Claude Code when it is installed on the host, on exactly the model the bot
  names, whatever engine the bot is on (fix/claude-summaries-on-claude-code). Antigravity: Claude Code, then Antigravity's
  own Claude, then Gemini 4 Hydrogen low; `compactorRunner: "engine"` still means Antigravity only. pi: Claude Code, then
  pi's own Anthropic sign-in or API key, then the light model of the chat's own provider, with one notice. Codex is
  unchanged. A host without Claude Code keeps the routes it had. On hosts that have it, these summaries count towards
  the Claude Code sign-in's usage.
- Repeated Claude summaries read their shared text from the prompt cache instead of writing it again (one call at a
  time until the cache is filled).
- The bot's Edit sheet and `/status` say where Claude summaries run, and what follows when that fails.

## v0.1.29

v0.1.28 was never published (its release build stopped in CI on a release-notes test that did not know candidate
tags); v0.1.29 is that release, with the test fixed (fix/release-candidate-tag).

App-screen changes (the App section) reach an iPhone or the desktop app only with the next app build (TestFlight or an
over-the-air update for iPhone; the desktop download for the desktop app), not with the server update.

### App

- Offline: the app opens from its device caches (workspace, plugins, chats) while the first connection is made, and
  shows the cached workspace instead of "Connecting"; unsent text, chats on screen and query caches are saved when the
  app is hidden or the web page unloads (fix/offline-open, fix/offline-save).
- Over-the-air updates: Settings → About shows a downloaded update and "Restart to apply"; a READY update is applied on
  return after 15+ minutes in the background, held off while unsent or in-flight work would be lost; a failed check
  keeps an earlier READY download; publishes whose native side differs from the build are refused, with a signed
  rollback to the embedded bundle; the daemon logs each manifest answer (feat/ota-live, fix/ota-apply, feat/ota-auto-apply).
- Sent messages: the delivery tick sits in the trailing row pending and settled, so the bubble keeps one height.
- Resume: one heads snapshot stream at a time, the sync receiver mounts before connecting, and a chat leaving the
  list keeps its draft (fix/resume-race).
- Render speed: streaming code fences highlight incrementally, diff padding between hunks is capped, markdown
  splitting skips needless parses, the licences list is a text asset read on open (perf/highlight-diff,
  perf/app-render-paths); a streamed reply resolves link references as the whole reply does.
- Fixes: a backdrop tap during a sheet's mount closes it once presented; a second cached preparation keeps the finished
  reply; compact layout keeps the open route across a resize; chat search keys a chat's history by its file; a host
  without the bots plugin shows Paseo's providers again; mobile panels keep one screen-wide gesture.
- Client: the first reconnect after a drop goes at once; a dead file read leaves nothing behind (perf/client-hygiene).
- In-app voice mode removed (dictation and the OpenAI speech-to-text fallback stay; the OpenAI SDK loads only when
  configured; expo-keep-awake dropped) (perf/speech-lazy-voice-cut).
- Chats: a wheel-up stops following a streaming chat even on slow frames (web); a running tool-call group can be
  scrolled up while it grows (fix/stream-scroll-away, fix/overview-follow).
- Retry: a tap on Retry joins the retry already under way instead of starting a second one (fix/retry-tap).
- Sheets: a sheet's last rows stay on screen at its opening size; opening a compact web sheet no longer scrolls its
  container out of place (fix/sheet-bottom-rows).
- Host outage: one indicator per host in the agent panel, in plain words ("Reconnecting to <host>…", named reasons)
  instead of the raw socket error, which was clipped on narrow screens (fix/offline-banner).
- File editor: a failed file read is no longer shown as a change on disk; a deleted file's open copy stays until the
  reader reloads it (fix/file-false-conflict).
- File editor: unsaved text stays open when the file on disk stops being editable; Overwrite is not offered where the
  daemon refuses it (a binary file, or one over 1 MiB) (fix/editor-keeps-unsaved).
- Chats with images: a chat whose image loads while it opens stays at its end (fix/copy-across-image); the licences
  list on the web jumps to its end at once (fix/licences-list-end).
- Servers added by typed address: a chat opened by link no longer hangs on "Loading workspace" after the server
  restarts or the link drops; the probed client learns its host id, so sync resumes (fix/first-chat-stuck).

### Daemon and bots

- Models: Claude Opus 5.6 and Sonnet 5.6 are the defaults; compactors default to Sonnet 5.6 and run the exact version the
  profile names; Claude Agent SDK 0.3.354; the bundled pi is 1.11.0, and pi warms its prompt cache only while a run is
  going (`cacheWarming: "streaming"`, kept if you chose otherwise), so no paid requests after a run ends
  (feat/claude-5-6-defaults). Summaries keep each provider's status and Retry-After; the GitHub Copilot import warning
  states a cost in AI credits and that the import pauses when they run out.
- Missing summary model: if the model that writes a bot's summaries is withdrawn, renamed or not available to the
  account, the summaries are held (not counted against each message), the bot says so and asks for another, and it
  catches up by itself (fix/summary-model-missing).
- Chat import: the daemon carries a background import on after a restart, and once a rate limit or an out-of-credits
  wait is over; it runs on the user's own provider sign-ins, waits behind a limit a chat is waiting for, and switches
  the bot to the built memory while the bot is idle (the old memory is kept). `/optchat import status|pause|resume|discard`
  (and `finish` to switch now); a paused or failed import is left alone. An account out of credits holds the summaries
  instead of failing messages (fix/import-resume).
- Cut-off turns: what a bot had written when its turn was cut off (crash, restart, plugin reload) goes into its memory
  once, marked; the turn's text is saved every half second; no tool call stays running once its turn is over
  (fix/cut-off-turn, fix/plugin-reload-leak). A plugin reload ends the old instance's Claude Code, agy and codex processes.
- Summaries: a Claude compactor never runs on pi; it goes through each engine's own Claude route (Claude Code bots
  through the Claude Agent SDK); agy runs an unlisted Claude version on its newest of the same family; a summary waits
  for the account's model list instead of guessing a model; `agy -p` drops NUL bytes instead of crashing
  (fix/compactor-anthropic-route, fix/agy-summary-model-list).
- pi: new setting `engines.pi.useMyModels` (default off): the bots' pi follows your own pi (`engines.pi.myDir`, default
  ~/.pi/agent) for sign-ins, models.json, provider packages and the Scoped list (fix/pi-model-sync).
- Schedules: one scheduler per data dir (owner lock, atomic slot claim), so a job never fires twice (fix/sched-single-owner).
- Workers: the stall watcher finds a worker's background job however far back it started (fix/stall-tail).
- Group chats: a room post's echo keeps its client id, so a lost rooms.post answer no longer shows two bubbles.
- Antigravity bots: tools always see the current chat id; memory and instructions go as embedded resources; a
  profile's own compactor summarises; summary and steered-prompt usage reach the ledger; a chat never sends to an
  engine another host closed (fix/agy-prompt-env-summaries).
- Herdr: GC ages workers from the launch registry and never closes working panes or shared workspaces; install,
  start, uninstall and doctor use the bots' GC session and disable old GC timers; a herdr server the plugin starts
  stops with its daemon; a daemon without a service manager never uses the live session.
- Workers: launch.sh confirms the first prompt by polling, with one guarded Enter.
- Start-up: index.sqlite is reindexed in the background; the CLI is built once and imports only the command it runs.
- Server: the dead managed-process registry is gone and mock providers load only in dev; a log line after close no
  longer cuts daemon.log; the bundle finds its own paseo CLI.

### Build

- Release workflow: draft first. CI builds on a candidate tag vX-rc.N and leaves a DRAFT Release vX; publishing it
  creates tag vX, so a version tag never exists without its Release (fix/release-draft-first).
- iOS TestFlight upload signs in with the App Store Connect API key.
- Tests: browser suite runs against a production web export with no public internet; flaky unit, browser and lab
  tests now wait for events instead of the clock.
- Tests and lab: test and lab daemons stop when the process that started them dies (`PASEO_OWNER_PID`)
  (fix/daemon-teardown).
- Tests: e2e temp homes follow daemon.env, data/bots and the on-demand pi pack; a rewind e2e drift fixed.

## v0.1.27

The first release since v0.1.25: it carries everything listed under v0.1.26 (tagged, never released) plus the below.

### Daemon and bots

- Chat search: v0.1.26's pre-parse filter (raw text) is replaced by one on the rendered text, so a word split by
  formatting (`**zeb**ra`) is still found; other server speed-ups: the timeline tail page comes from the live
  projection, source seq ranges merge per range, timeline rows are counted in O(1), directory sync keeps its order
  without sorting per read.
- WebSocket send queue: ring-buffer lanes, and a stalled client's backlog is capped (32 MiB) instead of growing.
- Bots view cache: bodies over 64 MB stream instead of being held in memory.

### Build

- Release workflow: Sigstore trust data is fetched once (one cosign), then signing and verifying run 4 at a time
  reading it (`build/release-cosign.sh`). v0.1.26's release run failed because parallel cosign processes raced on one
  TUF cache ("failed to persist metadata"); `build/cosign-race-check.sh` reproduces it off CI.
- Perf freeze gate (`perf:check`, `perf:ratchet`, `perf:calibrate` in paseo/perf): deterministic metrics gated at
  x1.00, timings report-only.
- Tests: the bots' fake loopback servers answer by request, not arrival order (an intermittent httpPush failure);
  daemon e2e tests for timeline paging and one-chat search; lab journey J15 (four agents streaming beside the open chat).
- Tests: the app's line-diff test compares against golden digests made once by the old table walk
  (`lcs-align.golden.mjs`) instead of running it each time (it timed out on a busy machine).
- iOS: build 25.

## v0.1.26

Tag only: never released (release CI failed).

### Daemon and bots

- Chat search: one row per bot log (a bot's Claude Code and Antigravity chats share one log, so an archived chat on
  the other engine no longer repeats the newest hit), and messages that cannot match are skipped before their
  Markdown is parsed: a full search over real bot logs about 4-8x faster.
- Dictation: debug log "Dictation stream started".

### App

- Command Center chat search: while it runs the header shows a spinner and the list no longer says "No matches"; a
  search interrupted by a dropped connection resumes from where it stopped once the app reconnects (up to 60 s,
  three tries), or says "Chat search failed: …".
- Dictation: pressing the mic while the app reconnects records at once and streams the clip when the link is back,
  instead of doing nothing; the agent composer's mic stays enabled while the link recovers.
- Composer model chip: the thinking label (e.g. "Persistent", "Ultra") is no longer hidden on the web app when it fits.
- Faster: theme colours load without the highlight parser, the diff view no longer builds an M×N table (a large
  diff 28 ms -> 0.8 ms), and streaming reuses its render caches while tokens arrive.
- Android audio: thread-safe playback queue, a full tearDown, and a correct mic level (compile-checked only).
- Unused dependencies removed: `@anthropic-ai/sdk`, `p-memoize`, `yaml` (server), `tree-kill` (cli), `expo-image`,
  `react-native-draggable-flatlist` (app); the relay's `ws` is a dev dependency.

### Build

- Release workflow: every build starts right after the tests, cosign assets are built beside them, signing runs 4 at a
  time; the core .tar.gz and .tar.zst are written at once (same artifacts, same checks).
- iOS: build 24. The simulator gate can run flows through Maestro's XCTest runner directly (`IOS_SIM_DRIVER`), has a
  chat-search-drop check, and its r10 screens are the same on every run; app unit tests 147 s -> 47 s.

## v0.1.25

### Daemon and bots

- Codex bot engine: bots can run on OpenAI Codex through `codex app-server`, one persistent thread per bot (resumed
  across turns, idle parks and daemon restarts), with OptChat memory tools attached over MCP and summaries through
  `codex exec`. Tools run without asking by default; `DINOBOT_CODEX_ASK_PERMISSIONS=1` asks in the app instead. Plan
  usage card from Codex's rate limits. Workers can run on Codex (`launch.sh --engine codex`, worker engine setting
  "Codex"; opt-in, never automatic). New config key `engines.codex.bin` (`CODEX_BIN`).
- Group chats: `bot-room read <group> [--before|--around <id>] [--limit n]` lets a member bot read the group's
  history (oldest first; it does not move the bot's seen marker). Catch-up lines carry ids and reply parents (up to
  5 back) under "Replying to:", and a cut catch-up says how to page back ("…N earlier"). A bot's first message
  from a group includes the group's description and its members and leads.
- Dictation: the daemon acknowledges a start at once; audio that arrives before speech recognition is ready is held
  and passed on in order, and a finish waits for it. Stop no longer leaves the mic unusable for up to 30 s
  ("Timeout waiting for message (30000ms)") on a cold speech model.

### App

- Dictation: the mic can be pressed again while the stopped clip is still transcribing; texts are delivered once,
  in order; a failed clip can be retried. "Insert and send" is kept per clip. The same in group chats. Finished
  dictation senders close their subscriptions.
- Dictation across a reconnect: a stopped clip waits for the link (up to 60 s per wait) and is resumed under the same
  id, instead of failing with "Timed out waiting for dictation stream delivery"; the mic and Stop work while the
  link recovers, and a link lost while the next clip starts keeps the recording.
- Composer: the bot chat keeps its one engine-and-model menu, now drawn as the app's model chip (provider glyph, short
  model, thinking, e.g. "Opus 5.5 Medium"), as in v0.1.22, instead of the long "Claude Code · model · thinking" label
  that ran under the usage ring and mic. The chip is exported to plugins (`ComposerModelChip` in
  `@getpaseo/plugin/client/ui`); apps without it get a short label with no engine name.
- Chat list: a list pinned to the bottom stays pinned on iOS when rows are added or grow (it could stop about 60 px
  short of the end with the scroll-to-bottom button showing).

### Build

- iOS: build 23; the TestFlight scripts say "on battery" instead of exiting silently, the build lock releases on
  battery, and an internal TestFlight group with access to all builds is no longer posted to (it answered 404).
  The simulator gate has dictation-restart checks (agent and group composers, holding the link through a
  reconnect) and a composer-overlap check, and runs faster: parallel simulator slots (`--shards N`), the build lock
  only around the build, an app cache keyed by the app's inputs (and no expo prebuild when the native project is
  unchanged).
- iOS preview updates: the public update-signing certificate is in the app (`certs/ota-certificate.pem`); TestFlight
  builds from build 24 carry expo-updates switched on with it, and `scripts/ota-preview.sh` signs and publishes a
  checkout's JS to a daemon for that build (the private key is never in the repo or on a build machine).
- Release builds compress the packs side by side (same bytes, about 105 s to 68 s).

## v0.1.24

### Daemon and bots

- Group chats deliver through bots' main chats: a group message lands in each woken bot's main chat and the bot
  answers with `bot-room post <group> --re <id>`; room sessions no longer answer. @Name wakes only the named bots;
  a message from the owner naming nobody wakes the group's leads; a bot's @all posts but wakes nobody; replies to the
  phone are collapsed within 60 s. One shared wake policy for DMs and groups.
- Client: `agent.forceQueued(messageId)` sends a queued message now.
- Scheduled jobs find the Claude Code transcript by session id instead of the working-directory slug (no more
  60-minute timeouts when the bots folder is a symlink).
- Search covers bot chat history (Claude Code and Antigravity chats, archived bots included).
- Reconnect timing: one record per phone reconnect, kept on the phone and on the daemon.

### App

- Group chat screen: "Send now" beside Send and under a queued message; member states (idle, working, queued, read
  no reply); the Assign toggle is gone. DMs tab: "Send now" on a reply still queued behind the bot's turn.

### Fixed

- Archived bots and other home sheets no longer stack two or three deep after going back from a group.

### Build

- iOS: pods below the app's minimum iOS are raised at pod install; TestFlight build scripts are in the repo; build
  22; the simulator gate reuses one checkout on the Mac and prunes old runs.

## v0.1.23

### Daemon and bots

- Sudo approval: `dinobot sudo -- <command>` (and `paseo sudo`) asks the paired app for the sudo password through
  sudo's askpass helper; the app shows a card with Approve and Deny. `daemon.sudoApproval` (`PASEO_SUDO_APPROVAL`)
  turns it off.
- Plain Send queues the message until the current turn ends; "Send now" steers the running turn. Bot DMs still steer.
- `bot-worker add` merges into the record `launch.sh` wrote instead of replacing it; a mid-job report no longer hides
  a live background task.

### Build

- The repo is built and installed with pnpm 9.15 (hoisted linker, one shared store) instead of npm.

### Fixed

- Group chat screen no longer blank on iOS (the composer's swipe controller runs under Hermes); a plugin screen that
  fails shows its error below the header with Retry.
- iOS: a cold-start link reaches the app under the UIScene lifecycle.
- Every bottom sheet puts the keyboard away when it opens; the usage sheet opened from the composer keeps the draft.
- iOS simulator gate: one fixed tree path, follow a run still in progress, steadier clock.

## v0.1.22

### Install and update

- The core tarball is smaller: the pi engine, plugin compiler, voice and HEIC packs ship as separate release files
  (`dinobot-<target>-pack-<name>.tar.zst`), fetched on first use and checked against the core's signed MANIFEST.
  The bots plugin ships prebuilt; the web UI ships Brotli-compressed only.
- `install.sh` and `dinobot update` verify the Sigstore bundle keyless with sigstore-js on DinoBot's own Node (no
  cosign download); `--verify=cosign` / `DINOBOT_VERIFY=cosign` still checks the same bundle with cosign. Updates
  keep `previous.tar.zst`; `dinobot rollback` restores it. Interrupted downloads resume.
- One data root (`DINOBOT_HOME`): bots under `data/bots` (the old path stays as a symlink), chat logs, one usage
  ledger and a search index; `dinobot data where|export|delete|reindex|migrate [--undo]`; Settings → Your data.
- Typed config schema: `config.json` holds every setting (daemon tuning, engines, bot-dm caps, OptChat, local
  speech, rollback flags); `daemon.env` is generated from it; daemon secrets move to `secrets/`. Reference in
  docs/config.md.

### Daemon and bots

- In-service bot scheduler (calendar, catch-up, no overlap, per-run time limit) with `bot-schedule`; the systemd
  timers migrate reversibly (`DINOBOT_SCHEDULER=systemd` rolls back). Agent schedules stop a hung run after 2 h.
- Plugins run in-process prebuilt (`PASEO_PLUGIN_HOST=child` rolls back); one notifier for every push.
- Engines stop when idle and rehydrate on the next message (Claude Code SDK and terminal, Antigravity, pi).
- Rate-limit auto-resume for bots and workers (`DINOBOT_AUTO_RESUME`).
- Link layer: acknowledged upload window, resume from offset, sync cursors on reconnect; an optional phone store
  for collections, outbox and drafts (off by default).
- Signed over-the-air app updates served by the daemon (off unless configured).
- Antigravity: selectable as the worker engine; steering a running turn; runs without permission prompts by
  default; summaries are a visible option.
- One engine/model/thinking menu for bots. Chat media are kept forever by default (`retention.mediaDays`).
- Smaller web bundle: Mermaid, icons, locales and the thinking tone load on demand.

### Fixed

- Steered and queued messages are shown where the agent took them.
- Claude Code bots: Stop ends the turn even mid-tool, and the next message resumes the session; a worker waiting
  on its own background job counts as running.
- Antigravity usage counts its input as uncached; summaries run on the model's lowest level.
- iOS: UIScene lifecycle for Xcode 27 / the iOS 27 SDK.

## v0.1.21

### Engines

- One engine setting per bot (`chat.engine` in `.bot.json`, with model and thinking level), read from one engine
  table; the old `chat.provider` is still written, so going back to an older version keeps working.
- Claude Code runs behind the engine contract (one session per bot, turns routed by message and turn id), with a
  conformance suite every engine passes.
- New engine: Antigravity (`agy acp`), with OptChat memory (view first, zoom and search as tools), summaries by
  `agy -p`, attachments readable without asking, readable sign-in, quota and executor errors, and a quota card in
  the Usage sheet (refreshed by hand). Edit bot picks engine, model and thinking; switching back keeps the memory.

### Fixed

- Claude Code bots: a turn ends in the chat that sent it. A scheduled run no longer stays "already running" when
  Paseo's workspace-naming side agent opened after it; throwaway side sessions are refused and never typed into the
  bot's Claude Code. `run-once` waits for a run that started.
- Wording: `dinobot update`, the sign-in card and Settings > Providers say what Claude Code bots run on now that the
  Agent SDK is the default; an API error with no text no longer points at the bot's terminal.

## v0.1.20

### Chat

- Paste any file into the chat box to attach it: a paste goes through the same path as a drop or
  the + button (same uploads and limits); before, only images could be pasted. Text still pastes
  as text. The iPhone and iPad app needs the new TestFlight build.
- Search bot chats from the Command Center, by bot name, title and message text, archived chats
  included (read from their session file, never resumed). Tapping an archived hit opens it in its
  workspace.

### Fixed

- Agent attention notifications name the sender: the bot's name (or the group chat member, worker
  or agent title) instead of "Agent finished" / "Agent needs permission".
- The [dictated] flag stays with dictated text on every send route: after the composer remounts,
  from the queue, the outbox edit and group chats.
- Claude Code bots: delivery is idempotent on the client message id, so a late acknowledgement or a
  requeue no longer delivers a message twice.
- Composer: swipe-to-dismiss goes by intent. Dragging a text selection never closes the keyboard; on
  the text only a fast flick down does, elsewhere on the box a downward swipe.

## v0.1.19

### Claude Code bots

- Claude Code bots run on the Claude Agent SDK by default: one long-lived SDK session per bot with
  the same `claude` binary, login, model, tools, plugins and base URL as before, but no terminal pane.
  Messages are acknowledged by ID and multi-line text is sent as-is. The SDK is not shipped: the
  daemon fetches the pinned version from npm on first start and checks its checksum
  (`DINOBOT_CLAUDE_SDK_DIR` points at a local copy instead). The terminal (TUI) runtime is still
  there: `"cc": { "runtime": "tui" }` in a bot's `.bot.json`, or `DINOBOT_CC_RUNTIME=tui` in the
  daemon env for every bot, then one restart. On the SDK a daemon restart starts a fresh session
  (memory is kept; a turn in progress is lost).
- `dinobot doctor` shows the Claude Code runtime and whether the SDK is present.
- Opt-in cache marks for Claude Code bots behind a proxy: a small local shim marks the unchanged
  part of the chat view so the next turn reads it from cache. Off by default; `"viewCache": true`
  in a bot's cc settings or `DINOBOT_CC_VIEW_CACHE=1` turns it on.
- `scripts/cc-usage-compare.py`: Claude Code usage per bot, day and runtime.

### Fixed

- Claude Code's `/compact` records no longer end up in a bot's memory.

## v0.1.18

### Chat

- Drop images, videos and files on the chat to attach them, exactly as the + button would (same
  size limits). The iPhone and iPad app gets a drop target too; it needs the new TestFlight build.
- Bots group chats: a message you send is saved first and retried with the same ID across
  disconnects, plugin reloads and restarts until it is delivered, so a failed send is no longer
  just a toast. The group draft, dictated text included, is kept when the screen remounts.
- Dictation is kept until its text lands: switching screens, a plugin reload or the app being
  killed mid-recording no longer drops the audio. A failed transcription keeps the audio and
  offers retry; the web app keeps it across a reload. An empty transcript says so instead of
  quietly going back to idle. A mic tap while recording now stops and inserts the text.

### Fixed

- Long replies no longer lose their last line on iOS, or words after a tool call: the app places
  each part of a reply where it belongs and, at the end of a turn, checks what it shows against
  the host's copy and reloads it if they differ.
- Phones no longer show the old workspace side drawer over a chat (from the edge swipe, the menu
  button or a short drag); the swipe and the menu button go back to the home.
- An update no longer fails now and then with "Premature close" while it unpacks, and the
  installer no longer prints a shell error mid-screen while a download finishes.
- Phone sign-in no longer crashes the host when pi exits before reading its input.
- Workers: their herdr server has one owner (no restart loop of its service), and the bots get one
  message per worker when it is blocked, idle without a report, stalled or gone.
- `dinobot update` no longer cuts off a bot mid-reply: before it restarts the daemon it waits until
  no bot is mid-turn (the same check as `bot-restart`, up to 20 minutes), and says who it waits for.
  `dinobot update --now` restarts without waiting. It also checks for free disk space before it
  downloads anything.
- `bot-restart` no longer waits on bots in `error`: only a turn that runs (`running`, or a Claude
  Code terminal `working` or `blocked`) holds a restart. New: `bot-restart wait-idle`.
- Claude Code bots' terminals start again on the new bot code after an update (or any change of
  it), once each is idle; before, they kept running the old code until closed by hand.

## v0.1.17

### Chat

- Usage (the Settings card and the sidebar) keeps the last reports from each computer and shows
  them offline or on a cold start, with their Updated time. The provider list is read from the
  copy on disk until a live one loads.
- While the computer is not connected, an open turn is shown as last known: no timer or working
  indicator, and the composer shows a plain Send.
- Bot DMs are pushed to the app by the host instead of polled every 10 to
  30 seconds, so new messages and delivery statuses show at once. An older host is still polled.

### Fixed

- A message you sent no longer stays pinned at the bottom of the chat, under every later reply,
  when you come back after more than a page of new messages. The host now tells the app where
  the message's row is; with an older host the app settles it when every loaded row is newer.
- Claude Code bots: every user message in replayed history, and messages kept through a host
  restart, carry the app's message ID, so the app matches them to what you sent.
- A photo sent over a slow uplink no longer times out at 60 seconds and restarts from the first
  byte: the upload waits as long as the photo needs to drain.
- A pending message whose last attempt failed shows "Retrying: <error>" while the computer is
  connected, so a message stuck in a resend loop no longer looks like one on its way.

## v0.1.16

### Chat

- The attach menu takes videos from your library (uploaded to your computer as files, up to
  200 MB) and Take photo (camera). The bot gets a video's saved path, type and duration, so it
  can pull frames; a Claude Code bot gets an uploaded file's path.
- Files you send show as chips (icon, name, size) and stay on your message, also when the chat is
  read back from the bot's history; tap a chip to download the file again. Long names are
  shortened so the extension shows.
- Images in the chat (yours, tool images and images in replies) show whole in a box sized to the
  image instead of being cropped. Long-press one, or use the full-screen view, to save it to
  Photos or share it.

### Desktop

- The desktop app checks the public release at most every 6 hours and shows "New version
  available" with a download for this computer; dismissed per version.
- On macOS, `dinobot update` says when the installed desktop app is older than the new release,
  with the release page link.

### Fixed

- Many large photos no longer freeze the app or loop on "Reconnecting": photos are scaled down,
  uploaded one by one ahead of the message (with progress) and a retry sends only the rest. An
  older host gets photos inline as before, and a message too big for it fails at once with a note
  to update the host.
- A computer whose bots already work (its own Claude login or a proxy that holds it) is not asked
  to sign in again after pairing again; Settings shows "Your proxy holds the login" for a proxy.
- Claude Code bots: a stopped message that Claude Code put back in its input box is cleared before
  the next one, so the two are no longer sent as one; a step's text stays whole before the tool
  call that follows it.
- Usage shows one Claude card per computer: the Claude Code card stands in for the Claude sign-in
  card.

## v0.1.15

### Pi and Claude Code only

- Bots and workers run on pi or Claude Code. The other coding agents the app could start (Codex,
  OpenCode, OMP, the ACP agents and the Claude Agent SDK agent) are removed, with
  `dinobot claude-code install` (it fetched that SDK). `dinobot claude-code install-cli` stays.
- Old pages the app no longer used are removed.

### Claude Code bots

- A running Bash command's output shows in the chat while it runs.
- `/skill:<name>` and `/compact` work as on a pi bot.
- The app's session list, rewind and the `/optchat` profile tools work on a Claude Code bot's
  OptChat profile.
- A new chat opens with the bot's history.
- A bot's model list is rebuilt when its engine or proxy changes; the model aliases keep their
  effort levels.
- A bot's restart guard stops it from restarting DinoBot from its own session; `bot-restart` is the
  one command for restarts and reloads. Claude Code workers compact at 200k tokens.

### Fixed

- A reload of the bots plugin no longer remounts the bots page or downloads every avatar again; a
  reload checks the new plugin before it stops the running one.
- Images you send to a pi bot are kept, so the chat still shows them after an engine switch.
- New chat follows a bot's engine switch instead of keeping the old chat's engine.
- The pairing code carries one address, the tailnet IP (no MagicDNS name): with both, the app
  switched between them under load and each switch reloaded the bots screen. An app built
  from this release (desktop or iPhone) drops a saved name beside the IP by itself;
  existing pairings keep working and need no new pairing.
- Direct connections stay end-to-end encrypted, as before: DinoBot refuses an unencrypted
  connection from another machine (an outdated app is told to update), and the app refuses to send
  the password over a connection that has no key (it asks you to pair again).

## v0.1.14

### Claude Code bots work like pi bots

- The answer streams into the chat as it is written.
- A turn Claude Code ends on an API error (retries used up, the context limit) or a refusal shows
  as failed, with Claude Code's own words, not as a cancel.
- A prompt waiting in the bot's terminal (a permission question) shows in the chat as a permission
  card and sends an attention push; it clears when the bot moves on.
- Stopped and failed turns are kept in the bot's memory, as on pi; memory warnings show in the
  chat; the bot's profile is checkpointed in git; an imported memory is opened as on pi; the Tool
  digest setting is honoured.
- A model or effort switch applies from the turn's next step, with no restart.
- A reopened chat shows its tool calls and the images you sent; images a tool returns (a
  screenshot, a picture it read) show in the chat.
- A message sent mid-turn is taken (queued and typed when the bot is free); Stop while your message
  is being typed stops that turn; a daemon restart mid-turn no longer types a message twice; a bot
  whose Claude Code restarts mid-turn fails that turn with a clear reason.
- Claude Code bots can search and fetch the web (WebSearch, WebFetch).
- The new-bot sheet offers pi or Claude Code. In a room, a Claude Code bot's seat runs on pi with the
  bot's own Claude model, or says clearly that pi needs an Anthropic sign-in.
- After updating, a Claude Code bot picks up its new mods the next time its Claude Code starts.

### Offline sending

- A message sent while the app is not connected to your computer yet waits in the chat (a clock
  icon) and is sent when the connection is back.

### Fixed

- The chat header reuses the avatar copies the bots list already has, so a bot's picture shows at
  once; designed avatars are centred.
- Pairing by QR code uses a one-use ticket only; the password is no longer in the QR code. Builds
  older than 12 cannot pair by QR (pair with the link, or set `DINOBOT_PAIRING_QR=ticket+password`
  on that computer).

## v0.1.13

### Restarts

- A bot still never restarts or stops DinoBot from its own session (it runs inside DinoBot, so
  that would cut off its reply). When a restart is needed it now starts a worker for it, instead
  of giving you the command: the worker waits until no bot is mid-turn, restarts once and checks
  DinoBot is back.

### Fixed

- The workers skill told bots to forbid "restart services" in every worker's brief, which blocked
  that restart worker. A worker now restarts DinoBot or a service only when that is its task.

## v0.1.12

### Choose models with Claude Code

- On a computer signed in to Claude Code, setup's "Choose models" (and Settings › Bot models) lists
  Claude Code's models: its aliases (Opus, Sonnet, Haiku, Fable: each follows the newest model of
  its family), then the model ids your login can use, each with Claude Code's effort levels. They
  sit next to pi's models when pi is signed in too.
- Suggestions for a Claude login: Opus for bot chats on a Max plan (Sonnet on Pro), Sonnet at
  medium effort for summaries and workers. pi's suggestions still win when pi has some.
- A Claude Code pick runs where Claude Code runs: bot chats on Claude Code, summaries in the bot's
  own Claude Code session, workers with `claude --model`. pi's own defaults are left alone.

### Usage cards for Claude Code bots

- A Claude Code bot's chat shows its rate limits (Session, Weekly, spend limit) as usage cards,
  read from what the bot's Claude Code reports. A bot behind an API key or proxy gets no card.

### Fixed

- Setup looped on a computer signed in only to Claude Code: the sign-in step said "Already signed
  in", "Choose models" found no models and sent you back to sign in. Now the models are listed;
  and if a computer lists none while you are signed in, the screen says so and goes on
  ("Continue", with "Add another sign-in" as the second choice), never back to sign-in first.
- The installer stopped with "_bar…: unbound variable" while downloading on macOS (its /bin/sh,
  bash 3.2, read part of the progress bar's character as a variable name). A test now checks
  every shipped shell script for the pattern.
- `dinobot doctor` printed "FAIL sign-in: no AI sign-in found" on Claude-Code-only setups. A
  Claude Code login now counts, and is named on the sign-in line.

## v0.1.11

### Bots can run on Claude Code

- A bot can now run on your own Claude Code login (your Claude Pro/Max plan): its chat is Claude
  Code's terminal app, with the bot's memory, tools and DMs as before. A new chat with no pi model
  and a Claude plan login starts on Claude Code; `bots.create` can make a Claude Code bot directly.
- The app shows what a Claude Code bot is doing: its thinking, each tool call with the command,
  file or search it used, a context meter, the chat's cost (summaries included) and rate limits.
- The model picker lists the Claude models your login can use, newest first; picking a model or
  effort restarts the bot's Claude Code once it is not mid-turn.
- Messages are typed into the bot's Claude Code only when it is idle, checked against its
  transcript, and never typed twice; a message sent just as a turn starts joins that turn. Bot DMs
  and room messages still arrive after you press Stop.
- A Claude Code bot sees the same skills a pi bot does (the bots plugin's, its own and your
  global ones), and finds its own AGENTS.md.
- Optional: a bot (or every bot) can send Claude Code through an Anthropic API proxy you run
  (`.bot.json` `cc.baseUrl`/`cc.authToken`, or `DINOBOT_CC_BASE_URL`/`DINOBOT_CC_AUTH_TOKEN`).
  Unset, nothing changes.

### Sign-in, defaults, workers

- Sign-in reads as two options: Claude Code (recommended) or pi with its providers, and says which
  terminal app your bots run in. The old pi-only first-run screen is gone; an older computer gets
  both options and is asked to update. Settings › Providers matches.
- Summaries (compaction) default to Claude Sonnet 5.5 at medium effort, or GPT-6.1 Sol at low for a
  ChatGPT sign-in; other sign-ins are asked during setup. A Claude Code bot can run its summaries
  on the computer's pi instead ("Summaries run on" in the Edit sheet); if pi fails it falls back.
- Workers default to Claude Code when it is signed in, else pi. Settings › Host › Agents › Workers
  sets the one default for all bots; a bot can keep its own default when you ask it to.
- New bots get a random default avatar (one of the 27 pack characters in its own look), and the
  first time you open a new bot its DMs tab opens once.

### One-use pairing codes, and devices stay paired without the password (QR2)

- Every pairing code (setup, `dinobot pair`, `dinobot pair --link`) carries a fresh one-use
  ticket: it works for one phone or computer, for 10 minutes. A second device needs its own code
  (`dinobot pair` again). A used ticket stays used after a restart.
- The app trades the ticket (or, on a phone paired before, its stored password) for a device
  token that keeps it paired: it lasts 180 days and is renewed whenever the device connects, so it
  ends only after about 180 days unused. A renewal lost with a dropped connection no longer signs
  a device out (the previous token stays valid for 7 days). Restarts and updates keep it.
- Once the app holds a device token, it deletes the password it stored for that computer.
- **For now the code still carries the password too**, so app builds without ticket support keep
  pairing. Once the TestFlight build that understands tickets is approved, one setting
  (`pairingQr` in `lib/product.json`: `"ticket"`) takes the password out of the code.
- New: `dinobot devices` lists the paired phones and computers; `dinobot devices --revoke <n>`
  unpairs one, `--revoke-all` unpairs all and voids every unused code. A revoked device is refused
  at its next connect.
- A refused code says so in the app ("expired or already used, run `dinobot pair`") instead of
  asking for a password.

### The installer's terminal screens give the important parts room

- At a real terminal, the install shows three steps (Download, Set up this computer, Connect your
  phone), one progress line redrawn in place, and a `✓` line per finished part. Paths, retries,
  checksum and signature detail go to `~/.dinobot/logs/install.log` and `~/.dinobot/logs/setup.log`,
  named only when something fails; an error is one sentence, the next step and the log path.
- Step 3 starts on a fresh screen with the pairing code and the one instruction beside or under it.
  When the window is too small for the whole code (macOS Terminal's default 80×24 cannot hold it),
  no partial code is shown: the screen says so, how big the window must be, and where the picture is
  (on a Mac it is already open in Preview); the code appears as soon as the window is resized.
  After the phone opens sign-in, the screen changes to "Now finish on your phone", then "Your bots
  are ready", then notes that need you ("Good to know").
- Text is wrapped to a readable column (at most 76 wide) read from the window each time; words,
  commands and paths are never broken. Sized for 80×24 up to 240×70; 60×20 still works.
- `update`, `uninstall` and `doctor` use the same look at a terminal.
- Piped output, CI and `TERM=dumb` print the plain lines as before; `NO_COLOR` keeps the layout
  without colour.

### Fixed

- Saving an avatar from the phone failed on every installed computer ("Cannot find package
  '@resvg/resvg-js'").
- `bot-dm` refused to run inside a Claude Code bot or worker; its errors now print their message
  instead of `[object Object]`.
- A background task finishing inside Claude Code is shown as a task note, not as your own words.
- The iPhone Live Activity no longer disappears and comes back every few seconds while the app is
  open (needs the next app build for the app half).

## v0.1.10

### The pairing QR picture is gone within 10 minutes, whatever happens

- Setup saves a picture of the pairing QR (`~/.dinobot/pairing-qr.png`, for terminals that draw
  the code with gaps). It holds your computer's pairing password, and it used to stay on disk
  unless the phone finished signing in while setup was still waiting. Now it is removed:
  when the app is signed in; when setup's 10-minute wait ends; when setup fails; on Ctrl-C, when
  setup is stopped, or when the terminal or SSH session closes; and, if setup itself was killed,
  by a small background helper at 10 minutes. After a reboot or a sleeping Mac, the DinoBot server
  removes any picture older than 10 minutes when it starts and once a minute. `dinobot doctor`
  reports and removes a stale one. `dinobot pair` shows a fresh code any time.
- Removing the picture does not change the password: a phone already paired stays paired.

### Claude Code users get "Your bots are ready"

- Setup's terminal now counts a Claude Code login (the same check as Settings › Providers ›
  Claude Code) once the app has paired and opened its sign-in step, so a Claude-Code-only setup
  sees "✓ Signed in from the app (Claude Code)" and "Your bots are ready" instead of waiting
  forever. A Claude Code login that was already on the computer does not count before the phone
  pairs.

### First-run steps in the app

- **Back on "Sign in for your bots" goes to the welcome screen**, which now offers "Continue
  setup", instead of bouncing straight back to sign-in (after an in-app scan) or leaving setup
  for good (after a pasted or tapped link).
- A failed in-app QR scan shows the same Tailscale help as a failed pairing link.
- The "Paste pairing link" field shows DinoBot's own link (`dinobot://pair/#offer=…`), not
  paseo.sh's.
- The app changes ship with the next iOS build.

## v0.1.9

### Claude Code first when you set up

- **Sign in for your bots starts with Claude Code** ("Uses your Claude Pro/Max plan"): Claude
  Code's own login, run by your computer, the same as Settings › Providers › Claude Code. pi's
  sign-ins follow; "Claude login (extra usage)" is last and now says plainly that it is billed per
  token on top of any Claude plan you pay for.
- **One button installs Claude Code, then logs you in.** When your computer has no `claude` yet,
  the card's button is "Install Claude Code": your computer runs Anthropic's own installer
  (`curl -fsSL https://claude.ai/install.sh | bash`, as you, no sudo; it lands in `~/.local/bin`),
  then the Claude Code login starts by itself. The app shows the steps (installing, log in, done)
  and "Try again" if something fails. The same button is on Settings › Providers. DinoBot never
  ships the Claude Code binary. In the terminal: `dinobot claude-code install-cli`.
- `dinobot doctor` says whether Claude Code is installed and logged in (optional, never a failure).

### No more getting stuck in the app's first-run steps

- **Choose models with nothing to choose** (no sign-in yet) shows "No models yet: sign in" with
  Sign in and Skip for now, instead of a disabled Continue. Sign in has a visible "Skip for now",
  and its Back button no longer jumps forward.
- **Settings › your computer › Providers › Bot models**: the models for bots, compaction and
  workers, any time after setup.
- The past-chats import step is skipped when there is nothing to import, and no longer shows a
  developer-only `~/scratch` option. Plainer words ("Workers"), and the install command on the
  welcome screen can be sent to your computer with Share (AirDrop, Messages…).
- iOS build 0.1.3 (12).

### Update, uninstall, reinstall

- **`dinobot update` is instant when you are up to date.** It compares the release's checksum
  first and downloads nothing (it used to fetch the whole 100-140 MB tarball, minutes on slow
  Wi-Fi, just to say "already up to date"). A real update shows a progress line and ends with the
  versions: `Updated DinoBot 0.1.8 -> 0.1.9`.
- **The new version finishes its own update.** After the swap, `update` runs the new version's
  post-update step (wrappers, services, the `~/.local/bin` link, saved settings) and rolls back if
  it fails. No more "run update a second time" (from the update after v0.1.9 on; the update to
  v0.1.9 itself still runs the old updater).
- **`dinobot uninstall` asks first** and says what goes: your AI sign-ins and the phone's pairing
  (after a reinstall you sign in again and scan a new code). Your bots and memories stay. It also
  says: to update, run `dinobot update`, no need to uninstall. `--yes` skips the question; without
  a terminal it needs `--yes`.
- **Shared-Mac settings survive.** `DINOBOT_TAILNET_ADDRESS`, `DINOBOT_TAILSCALE_BIN`,
  `DINOBOT_TAILSCALE_SOCKET` and `DINOBOT_PORT` are saved in `~/.config/dinobot/install.env`
  (mode 600) once setup works with them; every command and a reinstall read them. Plain uninstall
  keeps the file, `--purge` deletes it.
- **New shared-Mac route without a second Tailscale**: the owner shares the Mac with your Tailscale
  account, and `DINOBOT_TAILNET_ADDRESS=<the Mac's Tailscale IP>` replaces the stand-in script.
  The safety stop names both routes, links the guide, and prints the exact command to finish
  (`~/.dinobot/bin/dinobot setup`, nothing downloaded again).

### Install

- **Flaky networks**: every download has a short connect timeout, drops a stalled transfer, and
  retries up to 6 times, each try resuming where the last stopped. If it still fails, run the same
  install command again: it carries on from there. The signature checker's download shows its size.
- **The name is asked on the first install only**; running the install command again keeps it.
- **A quieter end of setup**: the QR, then only what needs you (the PATH line, `git`/`bzip2`
  missing on Linux, a Mac laptop that sleeps) and the done line. Addresses, timings and details:
  `dinobot setup --verbose` (and `~/.dinobot/state.json`).
- **`dinobot` alone prints the help** (it used to run setup again, with a new QR and a restart).
- Linux: while setup waits for Tailscale, it says to paste the Tailscale command into a **new**
  terminal window.
- Removed: the `--tailscale-embed` flag (it only printed "not built yet").

## v0.1.8

### The `dinobot` command is on your PATH

- **Setup links `~/.local/bin/dinobot`** to `~/.dinobot/bin/dinobot`, so you can type `dinobot pair`,
  `dinobot doctor` and so on instead of the full path. It creates `~/.local/bin` if needed and
  links only `dinobot` (not `paseo`, `herdr`, `pi` or `git`, so your own tools are never shadowed).
  Running setup again, or `dinobot update`, keeps the link and repairs it if it is stale.
- **A `~/.local/bin/dinobot` that is not DinoBot's is left alone.** Setup says so and keeps going;
  use `~/.dinobot/bin/dinobot` then.
- **No shell files are edited.** If `~/.local/bin` is not on your PATH, setup prints the exact one
  line to add for your shell (`~/.zshrc` for zsh, the Mac default; `~/.bashrc` for bash, the Linux
  default), and until then shows later commands with their full path.
- **Uninstall** (plain and `--purge`) removes `~/.local/bin/dinobot` only if it is DinoBot's link
  into `~/.dinobot`. The `~/.local/bin` folder always stays.
- Existing installs: the update to v0.1.8 runs the old updater, which does not know the link.
  Run `~/.dinobot/bin/dinobot update` once more afterwards: it says "already up to date" and adds
  the link (and the PATH line, if needed). `DINOBOT_NO_PATH_LINK=1` skips the link.

The iPhone app is unchanged (build 11).

## v0.1.7

### Uninstall (changed, read this before you run it)

- **`dinobot uninstall` now also removes your sign-ins.** It stops and removes the services and
  deletes all of `~/.dinobot`, including `pi/auth.json` (what `--purge` did before). Your bots and
  their memories (`~/bots`, `~/.optchat`, bot rooms) are kept, and it prints the command to
  delete them by hand.
- **`dinobot uninstall --purge` now deletes your bots and their memories too.** It is a full wipe:
  `~/.dinobot`, `~/bots`, `~/.optchat`, bot rooms, worker messages and herdr's state. It lists
  every path with its size and asks you to type `DELETE` (`--yes` skips the question; with no
  terminal and no `--yes` it refuses). It never deletes your home folder or anything above it,
  and never follows symlinks. Your own `~/.pi` and `~/.claude` are not touched.
- Both modes also remove the Windows start-up entry on WSL. `--purge` turns systemd linger off
  only if DinoBot's setup turned it on.

### App

- **Sign-in page.** Settings → Providers shows two engines: the pi card (each sign-in, ready or
  not, API keys shown only as prefix…last 4; sign in, sign in again, sign out) and the Claude
  Code card (login, plan, version, which bots use it; log in and log out).
- **Only OptChat providers.** On a DinoBot computer Paseo's own agent providers are turned off
  and the app shows only Bot sign-ins there. A provider a schedule still uses is left on.
- **Schedules: systemd timers work.** The timers section lists your user timers (with their
  description as the title) and can pause or resume one. System timers hide behind
  "Show all (+N system)".
- **Crash fix.** react-native-reanimated 4.3.4 fixes an iOS crash seen in TestFlight builds.
- **Folder links open as folders.** Tapping a `~/` folder link (`~/bots`) opens it in Files, or
  lists the folder in the tab, instead of "Requested path is not a file".

### Workers

- **Workers use the bots' pi sign-ins.** A pi worker gets the same pi folder as the bots, so a
  sign-in on the Providers page reaches workers too.
- **Claude Code workers.** `launch.sh --engine cc` starts a worker in Claude Code with a slim
  tool set and the workers' skill shortlist. The worker's budget is advisory, as for pi: the
  status line shows what it spent (and the budget, if the brief gives one); nothing blocks it.

### Voice

- **sherpa-onnx 2.0.1.** Kokoro reads with its lexicon (no espeak-ng); Parakeet retries once
  when it returns nothing for clear speech.

## v0.1.6

### Bots

- **Workers for every bot.** A bundled `workers` skill shows each bot how to hand a self-contained
  job to a helper agent in a terminal tab (brief, launch, steer, check, resume, close). Workers
  it starts get a short bundled skill list (`diagnose`, `tdd`, `screenshot-app`, `herdr`) and no
  other skills; `WORKER_SKILLS=<path>[:<path>]` adds some, `WORKER_SKILLS=none` drops the list.
  Third-party skills ship with their licences (see `plugins/bots/NOTICE`).
- **One shared bot prompt.** The how-to-act text (bot-dm, workers, rooms, house rules) is now one
  "DinoBot bot" section rendered per bot at run time. A bot's AGENTS.md holds only its own text:
  the old bot-dm block is removed at start (a backup is kept next to the file).
- **Skills per bot.** Bots see only the skills you allow: one shared list in
  `~/.optchat/skills.json` (default: `herdr` and `workers`), overridable per bot; any skill can be hidden.
- **Smaller prompts.** Web tool declarations are slimmer, imported-history guidance is sent only
  when memory holds imported history, and a compaction on another model sends its own short prompt.

### App

- **Add providers from the phone.** Settings → Providers lists, installs and removes providers on
  your computer; a provider link opens there. Installing a provider runs its code on your
  computer, so only add providers from people you trust.
- **Edit on a pending message keeps its text.**
- **Dictation.** Messages typed with the dictation button are marked as dictated for the bot.
  Voice mode off adds nothing.

### Install and sign-in

- **Sign-in asks once.** Picking a provider no longer shows the menu again;
  `dinobot signin [provider]` and `dinobot signin --list`.
- **Readable setup QR code** (pure black and white, plus a PNG on a Mac, removed after sign-in).
- **Download progress bar** in the installer.

## v0.1.5

### Faster, much smaller sync

- **Opening a chat sends far less.** Connecting, opening a chat and one reply used to move about
  129 KB between the computer and the phone; now about 3.6 KB. The bot list on a fresh start went
  from about 16 KB to about 3 KB. Long tool output and message bodies come when you open them.
- **The app opens from its cache first.** A chat you saw before (or the one a notification points
  to) shows at once from the phone's cache; the live state replaces it as soon as it arrives.

### Install

- **The installer says what it is doing.** The first line shows before any check, each step gets
  its own line, and the name question says the download is already running.
- **Plainer Tailscale steps** in the installer and the README (a three-step Quick start), and a
  short guide for two people on one Mac, each with their own Tailscale (`docs/shared-mac.md`).

### Bugs fixed

- **Restarts and updates no longer log the phone out.** The daemon kept the phone's sign-in
  (session token) in memory only, so every restart or `dinobot update` dropped it and the phone
  had to fall back to its saved password, or pair again. Session tokens now survive a restart
  (`session-tokens.json` in the daemon's home, mode 600, no token secrets in it). They still
  expire, and a password change still ends them.
- **The password hash stays the same across restarts.** With `PASEO_PASSWORD` in `daemon.env`
  the daemon used to hash it with a new salt at every start, which also ended every sign-in. It
  now keeps the hash (`daemon-password-hash`, mode 600) until the password changes.
- **`dinobot update` checks the pairing identity.** Before the restart it checks that the daemon
  key, server id, address, password and session-token key are unchanged. If one changed, it stops,
  puts the previous version back and does not restart. It checks again after the restart.
- **`bot-dm user --dry-run` now counts Expo devices.** It said `no_device` when the phone had only an Expo push token, although real pushes went out.

## v0.1.4

- **Shared Mac, own tailnet.** Each macOS account can run its own userspace `tailscaled` and point
  setup at it, so two people on one Mac each keep their own tailnet (README, "Second person
  on the same Mac").
- **`PASEO_TRUST_LOOPBACK`.** With a userspace `tailscaled` DinoBot listens on `127.0.0.1`, so the
  installer sets `PASEO_TRUST_LOOPBACK=false` there: other accounts on the same computer must pair
  like any other device. Default (unset or `true`) keeps the old behaviour.
- **Install URL.** `curl -fsSL https://omcdowell.github.io/dino-bot/install | sh` now serves the
  installer script (it fetches the latest release's signed `install.sh`) instead of an HTML page.
- Builds from this repo's in-tree folders (`paseo/`, `plugins/bots/`, `optchat/`,
  `addons/paseo-apns/`).

## v0.1.3

- First public release.
