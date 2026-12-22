# iOS simulator layer

The real app, built from a commit, on an iOS simulator on the Mac: R1's journeys J2–J4, the
release checks, a screenshot of every screen compared with its baseline, and a check for text that
is clipped or wider than its box. It runs before a release (`release-next.sh`) and nightly on the
Mac, not at merge: a run takes about 20–30 minutes, most of it the build.

```sh
test/ios-sim/run.sh                       # origin/next
test/ios-sim/run.sh --ref <commit|branch> --only J2,steer-order
test/ios-sim/run.sh --update-baselines    # accept today's screens as the baselines
test/ios-sim/run.sh --shards 2            # split the checks over 2 sim slots at once
```

`run.sh` runs on the Linux host. It sends the commit's tree (`git archive`) to the Mac over ssh and
runs `mac/run-on-mac.sh` there, then copies the results back to `./ios-sim-results/<stamp>/`.

Exit codes: `0` pass, `1` fail, `75` not run (the Mac is on battery, every sim slot is busy or the
shared build lock is held; nothing was built), `2` usage or connection problem.

### Transfers

The link to the Mac is slow (on 12 Dec: one ssh stream 50–130 KB/s, a new ssh connection 3–9 s;
a run once spent 6 min sending the 75 MB tree and an hour copying 354 MB of results back). So:

- one ssh connection (compressed) is shared by every command and poll;
- the tree goes as an **rsync delta** against the last tree sent (`$IOS_SIM_ROOT/sent`, cloned
  copy-on-write into `src/<stamp>`): only changed files cross. Without rsync on both sides, a
  zstd (else gzip) tar stream;
- the results come back as **one zstd archive**, fetched in `IOS_SIM_COPY_STREAMS` (4) byte ranges
  over separate connections and checked by sha256. On a pass that is the verdict, `results.json`,
  `screens/` and the small logs (a few MB); on a failure also `maestro/`, `device.log` and
  `xcodebuild.log` (`IOS_SIM_COPY=all`: always). The full results stay on the Mac
  (`mac-results.txt` says where); Maestro's per-flow copy of the whole simulator's system log is
  deleted for passed flows and never copied;
- `host-timings.txt` records the upload, run and copy times.

## What a run does

1. **Power:** it stops (75) unless the Mac is on mains power (the charger guard if installed, then
   `pmset -g batt`).
2. **Slot:** it takes one of `IOS_SIM_MAX_PARALLEL` (default 3) sim slots (`mac/slots.sh`;
   `$IOS_SIM_ROOT/slots/<n>.lock`, `shlock`: a live holder is never broken, a dead one's slot is
   taken over), held for the whole run. Slot n has its own tree `$IOS_SIM_ROOT/sim<n>`, daemon port
   `IOS_SIM_PORT + 10n` (6807, 6817, ...), simulator `dinobot-ios-sim-<n>` (cloned with
   `simctl clone` from `dinobot-ios-sim-base`) and DerivedData `derived-data-<n>`; results are per run
   already. So two runs (two workers, two commits) test at once.
   The commit's tree is synced (`rsync --delete`, `node_modules` kept) into the slot's tree, reused
   by that slot's runs: the app shows some of its paths (a plugin's directory), so the path must not
   change per run. `sim<n>` has the length of the old `tree/`, so the paths wrap the same, and their
   slot-dependent lines are masked on the `home` screen (`screens.json`). The copy sent to
   `src/<stamp>` is removed when the run ends, pass or fail.
   No free slot within `IOS_SIM_LOCK_WAIT` means exit 75.
3. **Build:** `build/pnpm.sh install --frozen-lockfile` (pnpm-lock.yaml) and the server, in the
   slot's tree with no lock. Then, unless the app is in the app cache, under the shared build
   lock `~/code/paseo-sim/.paseo-build.lock` (shared with the TestFlight build scripts, never broken;
   held past `IOS_SIM_LOCK_WAIT` means exit 75) and only for this: `expo prebuild` (own flavour;
   `IOS_SIM_FLAVOUR`; skipped when the slot's `ios/` was made from the same native inputs, below),
   `xcodebuild` Release for `iphonesimulator` with code signing off, and the copy
   of the app into the cache. `tools.json` says whether the app was `built`, `cached` or `reused`.
   - **App cache** (`$IOS_SIM_ROOT/apps/app-<key>-<flavour>/`): keyed by `APPKEY`, which run.sh
     computes from git's hashes of everything that goes into the app: `paseo/` minus what the app
     does not bundle (packages server, cli, desktop; docs, examples, skills, fastlane, top-level
     `*.md`), `lib/product.json` and `test/ios-sim/mac`. A commit that changes only the bots, the
     server, docs or tests reuses the app built for an earlier commit (`tools.json`: `app_key`,
     `app_commit`). Without an APPKEY (old run.sh) the key is the commit. `IOS_SIM_APP_CACHE=0`
     rebuilds; `IOS_SIM_APP_KEY=0` (on the machine that starts the run) keys by commit.
   - **Prebuild skip** (own flavour): the slot's `ios/` stays between runs, stamped
     (`ios/.ios-sim-prebuild`) with the Expo fingerprint of the native project (`@expo/fingerprint`:
     config, config plugins, autolinked native modules), a hash of the app's `targets/`, `plugins/`,
     `modules/`, `app.config.js`, `package.json`, the lockfile and `patches/`, and the Xcode version.
     Same stamp: no prebuild (~4.5 min), straight to `xcodebuild`. `IOS_SIM_PREBUILD_CACHE=0` always
     prebuilds. It uses the Xcode that `xcode-select` points at and
   writes the version to `tools.json`. Nothing is installed (apart from pnpm itself, fetched by
   `build/pnpm.sh` through `npm exec` when the Mac has no pnpm of the pinned version), signed or uploaded.
4. **Simulator:** the slot's own simulator, `dinobot-ios-sim-<n>` (`IOS_SIM_DEVICE`, default iPhone 16
   Pro, on the newest runtime). It is cloned once and slimmed once with
   [simslim](https://github.com/mobai-app/simslim) while shut down (profile `mac/simslim.json`: the
   daemons the layer does not use are disabled, about 2.1 GB instead of 3.7 GB per simulator; a clone
   starts stock, `simctl erase` keeps the slim state). Then on every run it is erased, booted, checked
   with `simslim verify` (repaired for this boot on drift), given a fixed status bar (9:41, full
   battery) and has the app installed. `tools.json` and `run.log` record the slim state and the
   simulator's memory after boot and after the layer. Without simslim on the Mac the run goes on stock,
   with a warning.
5. **Layer** (`run-layer.mjs`):
   - a throwaway daemon on the slot's port, 127.0.0.1:6807, 6817, ... (never 6767), with mock providers and the steer fixture
     plugin, and its own home under the results folder;
   - a TCP proxy between the app and the daemon is the "link" (`lib/link-proxy.mjs`): `down()` holds
     every byte, `up()` lets them through, `cut()` resets the connections;
   - the app pairs with the daemon through the proxy (a loopback direct connection);
   - the journeys and checks run, and each one ends with a screenshot.
6. **Pruning** (`mac/prune.sh`, at the end of every run; the TestFlight DerivedData only when the
   build lock is free to take for that moment): leftovers in `src/`
   (keeps the newest 3 and any younger than 12 h), `results/` (keeps the newest 20 and the newest
   pass; the release gate keeps its own copy on the host), and the TestFlight build scripts'
   DerivedData `../dd/dinobot-*` (keeps the newest 3), the app cache `apps/` (keeps the newest 4 and
   the last built). `IOS_SIM_KEEP_SRC`, `IOS_SIM_KEEP_RESULTS`,
   `IOS_SIM_KEEP_DD`, `IOS_SIM_SRC_GRACE_MIN` change the numbers.

### Journeys

`test/lab/journeys/j2-send.mjs`, `j3-blackout.mjs` and `j4-outbox.mjs` run unchanged through
`lib/simulator-driver.mjs`, which implements the lab's driver interface on the app:

- **What the person does** goes through the app. Maestro taps and types; chats open by deep link.
- **What the app shows** is read from the screen (the accessibility tree).
- **When things happened** is read from the daemon by a side client.

The latency budgets are wide, because Maestro takes seconds to type. The lab's client layer is the
latency gate; this layer checks behaviour on the real app.

### Checks (`checks.mjs`)

| id | what |
|---|---|
| `steer-order` | fix/steer-order. A fixture engine (`fixtures/steer-order-plugin`) takes a steer at the next tool result. The steer is typed while the first reply streams: a plain Send queues it, then "Send now" on its queued bubble steers it (the only steer path). Its row must show after the tool call and the first reply, before the closing reply, and only once. |
| `phone-store` | R10: an offline cold start (link down, app killed) still shows the chat's title and last prompt; a draft survives an app kill; a message sent offline is delivered exactly once when the link returns. The offline screens (`r10-cold-offline`, `r10-draft-restored`) show the connection banner alone, one line `Reconnecting to <host>…`, with no "Reconnecting to host" toast over it (baselines reset for OB1). |
| `mermaid` | R6's bundle: the app boots and a mermaid block renders as a diagram. Its labels are drawn and its source is not on screen. |
| `group-chat` | fix/groupchat-blank: a group opened by link shows its messages and the composer under the chat header. With a draft typed, the composer shows Send now and no Assign toggle (GD1 S5; screen `group-chat-draft`). |
| `usage-sheet-keyboard` | A sheet opened from the composer with the keyboard up is drawn above the keyboard; the draft stays. |
| `home-sheets` | fix/archived-sheet-stack: on the bots home, open the group from its row and go Back twice, then open each "⋯" sheet (Archived, New bot, New group chat): closing it once leaves the home (OCR; stacked sheets each need a close), and the archived bot is drawn once. |
| `dictation-restart` | fix/dictation-restart-gap (DR1). The daemon is restarted with dictation on (local speech, `--models`) for this check only; the others run with dictation off. In a chat, the composer mic starts a recording, pressed while the app reconnects (DR4, fix/dictation-press-reconnect): the link is held and the app's socket reset (`cut()`), and the press waits until the app's next connect is held at the proxy, so it lands mid-reconnect every run (the train of 14 Dec hit the reconnect backoff after a daemon restart by chance, and the press did nothing). It must record at once; with the link still held, the check waits up to 20 s for the app's own outage banner (`connection-banner`) before it takes `dictation-pressed-reconnecting.png`, so the screen is the same every run (OB1: before, the banner came and went between connect attempts and was caught in 1 run of 19), and fails if the "Reconnecting to host" toast is drawn with the banner or the banner shows a raw OS error; the link comes back and the daemon must log "Dictation stream started" within 60 s, the clip recorded offline reaching it. Then the link is held (`down()`), so the stopped clip stays "transcribing" however long Maestro takes, and one flow taps Stop ("Insert transcription"), screenshots the overlay (`dictation-stopped.png`), and must find its mic (`dictation-start-again`) within 3 s and record again with it (`dictation-recording-again.png`). Without the mic, `dictation-stuck` shows the overlay while the clip transcribes. The simulator records the Mac's input (silence here), so the clips end as "No speech was heard". DR3 (fix/dictation-reconnect): the flow keeps the link held until the app shows "Reconnecting to host" (its liveness check gave up on the socket, as in the v0.1.25 dry run; `dictation-reconnecting.png`), then Stop and the overlay's mic must still record (`dictation-recording-offline.png`). The link comes back, `dictation-outcome` stops the last clip and waits for the outcome. Silence ends as "Dictation failed: No speech was heard" (expected; the overlay cuts it to two lines, waived in `text-allow.json`). Any other failure fails the check: on screen, or in the app's log since the check began (`device.log`, "[useDictation] Failed to complete dictation", e.g. the old 30 s "Timed out waiting for dictation stream delivery", which the vault's later retry hides from the end screen). So does a daemon log (debug for this check) with no "Dictation stream resumed": the stopped clip must be finished under its own id. `dictation-outcome.png` is the end screen. |
| `group-dictation-restart` | fix/dictation-restart-2 (DR2). `dictation-restart` on a group chat (bots plugin), with dictation on the same way: the group composer's mic (`group-composer-mic`) starts a recording, pressed mid-reconnect as there (DR4, `group-dictation-pressed-reconnecting.png`), then with the link held one flow taps Stop, screenshots (`group-dictation-stopped.png`), must find the overlay's mic (`dictation-start-again`) within 3 s and record again (`group-dictation-recording-again.png`). The overlay is the app's; the plugin has to pass it `onStartAgain` for the mic to show. Without it, `group-dictation-stuck`. DR3: the same reconnect steps and outcome as `dictation-restart` (the group screen shows the drop as "Connection timed out", not the toast) (`group-dictation-reconnecting.png`, `group-dictation-recording-offline.png`, `group-dictation-outcome.png`). |
| `composer-overlap` | fix/composer-chip-look, CO3. A closed Claude Code bot chat (`fixtures/bot-chat.mjs`, seeded in the daemon's home; the plugin's `claude` is a stub and idle-stop keeps the quiet chat from starting it) on the reported model, claude-opus-5-5 at medium. With dictation on (as `dictation-restart`, so the mic is drawn), the composer must show the bots plugin's one engine and model menu (`bots-chat-menu`) drawn as the app's model chip (`ComposerModelChip`, as in v0.1.22): at most 34 pt high, at least 60 pt wide, with no "Claude Code · ..." words and no second model control (`combined-model-selector`). It must end before every other control drawn in the composer on its row (ring, mic, Voice; iOS lists them beside the composer's root, not in it), in light (`composer-overlap-bot`) and dark (`composer-overlap-bot-dark`; the simulator's appearance, set back to light after). One tap on it opens the menu (`composer-overlap-bot-menu`). Then a mock chat gets a long prompt and a one-line reply: at the bottom, both must end above the composer's top and no scroll-to-bottom button is drawn (`composer-overlap-bottom`), and its composer must be as high as the bot chat's (within 1 pt). |
| `offline-banner` | fix/offline-banner (OB1). The host's name on the phone is set to a long one on its settings page (`<scheme>://settings/hosts/<server id>/host`, `flows/rename-host.yaml`), a chat is opened and the link held and the socket reset. Within 20 s the agent panel must show its connection banner (`offline-banner-long-host.png`): one line ending in an ellipsis (`connection-banner-text-one-line`, so the text check waives it), in plain words (no "Offline:" or OS error such as "Socket is not connected"; the raw error is on the Network page), and no "Reconnecting to host" toast with it. The link comes back and the name is set back to the one the rename field showed. |
| `reconnect-timing` | fix/reconnect-timing. The app is sent to the back (Settings in front), its socket is cut, and it is brought to the front. A new foreground (or drop) record must reach the daemon's `diagnostics/reconnect-timing.jsonl` with every phase from attempt to ui, in order. |

### Screens

Each screen has `screens/<name>.png`, its accessibility tree (`.hierarchy.json`) and OCR
(`.ocr.json`, from Apple Vision via `mac/ocr.swift`).

- **Comparison** (`lib/compare.mjs`): a pixel counts as changed only when it differs from the
  baseline pixel and all eight of its neighbours by more than `threshold` on some channel, so
  anti-aliasing does not count. A screen fails when more than `maxDiffRatio` of its unmasked area
  changed. A failure writes `<name>.diff.png`.
- **Baselines** live on the Mac in `$IOS_SIM_ROOT/baselines/<device>-<runtime>/`, one set per
  simulator model and iOS version. A missing baseline is reported, not failed. Set the baselines
  with `--update-baselines` after looking at the screens.
- **Settings and masks** are in `screens.json`. Masks are rectangles in fractions of the screen,
  for every screen (`*`) or by screen name. Mask only what the screen does not test. `*` masks the
  Dynamic Island: SpringBoard sometimes draws it black in simctl's screenshot and sometimes not
  (39k px, three times the limit, on `r10-drained` on 14 Dec), and the app draws nothing there.
- **Message times** are the daemon's wall clock, shown in the phone's time zone. The layer's daemon
  runs on a test clock (`lib/daemon-clock.mjs`), at the real time until a check sets it
  (`useDaemonClock()` in a check's context) before each message, so the times match the baseline
  on every run. The layer sets it back after the check; setting it never restarts the daemon.
  A check that restarts the daemon (`restartDaemon`) gets it back once the observer and the app
  have both said hello to the new one. The phone-store check stamps its messages 23:28 and 23:30, today.
- **A chat's header** is the back-to-home arrow when a plugin gives the app a mobile home (the
  bots plugin, loaded when the run includes a bots check: every full run), else the menu icon. A
  screen waits for the header its run gives before the screenshot. An offline screen also waits
  for the connection banner, which shows once a fault has held 2 s.
- **Text check** (`lib/text-check.mjs`). It finds these kinds of problem:
  - `wider`: a text frame sticks out of its parent, or the drawn text sticks out of its frame;
  - `offscreen`: text is cut by the screen edge;
  - `clipped`: the drawn text stops at the frame edge before the text ends, with no ellipsis;
  - `truncated`: the drawn text ends in an ellipsis.

  Vision's line box can run on over an icon drawn right after a text (a message time's delivery
  tick), sometimes reading it as a symbol (`01:09 ~`). For `wider`, the drawn end is cut back to the
  text's own characters, and a box that runs into the next element on the row is not measured.
  Message times on other screens come from the real clock and differ per run, so the check copes
  with any time.

  A text that is one line by design (`numberOfLines={1}`: a list row's message preview) declares it
  with a `testID` that ends in `-one-line`. Its ellipsis is then listed under `waived`, not reported
  as `truncated`. React Native puts the testID on the Text's outer element, so the same text inside
  it inherits the declaration. `wider`, `offscreen` and `clipped` still apply to it. Use this, not
  an allow entry, for any one-line preview or subtitle whose full text the user can open.

  To waive another deliberate case the checker cannot know about, add it to `text-allow.json` as
  `{ "kind": "truncated", "id": "<regex>", "text": "<regex>", "reason": "..." }`.

Results go in `results.json`, `summary.txt` (its first line is the verdict), `layer.log`,
`daemon.log`, `run.log` and the build logs. `maestro/` holds each flow's log.

## Why Maestro

Maestro drives the installed app from outside: it taps by `testID`, types, and reads the
accessibility tree, using YAML flows (`flows/`) with no test target in the Xcode project. XCUITest
would need a UI-test target added to the Expo-generated project at every prebuild, plus Swift glue
to talk to the Node journeys. Maestro is a single CLI the Node layer calls, it is widely used for
React Native apps, and its flows read like the steps a person takes.

Each command is serialised, because two Maestro processes on one simulator interfere.

### The direct driver (`lib/xcuitest-client.mjs`, the default)

Every `maestro test` used to start a JVM, connect to the device, launch Maestro's XCTest runner and
check it, for every flow (several seconds each, around 100 flows a run). The layer now runs the
same flow files itself against that same runner, which it starts once per run
(`xcodebuild test-without-building` on the runner Maestro ships in `lib/maestro-ios-driver.jar`,
unpacked once per jar into `$IOS_SIM_ROOT/xctest-runner/`) and talks to over its HTTP port. It
follows Maestro 2.13's commands step by step: the same element lookup (`lib/hierarchy.mjs`: text and
id regexes, deepest match, off-screen elements dropped), the same timeouts (17 s for
`extendedWaitUntil`, 7 s for `when` and optional taps, counted from the last screen-changing
command), the same settling after taps, swipes and typing, the same `hideKeyboard`, `clearState` and
`waitForAnimationToEnd`. The flow files (`lib/flow-yaml.mjs`) are unchanged and still run under
Maestro; a construct the driver does not know fails the run instead of being skipped. There are no
retries: a failed command fails the flow, with the screen and hierarchy saved as Maestro does.
`IOS_SIM_DRIVER=maestro` runs the flows through the Maestro CLI as before.

## Settings

On the Linux host:

- `IOS_SIM_SSH`: the Mac's ssh alias (default `mac`).
- `IOS_SIM_RESULTS`: where results are copied (default `./ios-sim-results`).
- `IOS_SIM_SHARDS` (or `--shards N`): split one commit's checks over N runs at once, each in its own
  sim slot (default 1). The lists are balanced by past run times (`merge-shards.mjs`). The app is
  built once (the other shard waits on the build lock and then uses the cache). The results are
  merged into one folder (`results.json`, `summary.txt`, `screens/`, logs under `shard<n>/`). The
  merge is strict: a shard that failed, did not run, ran another commit or skipped an id makes the
  whole run fail or not run.
- `IOS_SIM_COPY=all`: copy back the full results (Maestro output, device and build logs) even on a pass.
- `IOS_SIM_COPY_STREAMS`: parallel connections for the copy-back (default 4).

On the Mac:

- `IOS_SIM_ROOT`: the work folder (default `~/code/paseo-sim/ios-sim`).
- `IOS_SIM_LOCK`: the build lock.
- `IOS_SIM_LOCK_WAIT`: seconds to wait for a sim slot and then the build lock, together (default 0).
- `IOS_SIM_MAX_PARALLEL`: sim slots, i.e. runs at once (default 3 with simslim-slimmed simulators; see `mac/slots.sh`).
- `IOS_SIM_SIMSLIM=0`: leave the simulator's daemons as they are (no simslim); `IOS_SIM_SIMSLIM_PROFILE`:
  another simslim profile. Undo on one simulator: `simslim off <udid> --preserve-boot-state` and remove
  `slots/<n>.simslim`.
- `IOS_SIM_APP_CACHE=0`: rebuild the app even when an app with the same inputs is cached.
- `IOS_SIM_PREBUILD_CACHE=0`: run `expo prebuild` even when the slot's `ios/` has the same native inputs.
- `IOS_SIM_DEVICE`: the simulator model.
- `IOS_SIM_BASELINES`: the baselines folder.
- `IOS_SIM_MAESTRO`: the path to the Maestro CLI (its `lib/maestro-ios-driver.jar` holds the runner the direct driver starts).
- `IOS_SIM_DRIVER`: `xcuitest` (default: flows run by `lib/xcuitest-client.mjs`) or `maestro` (one `maestro test` per flow).
- `IOS_SIM_PORT`: the base port; slot n's daemon listens on `IOS_SIM_PORT + 10n` (default 6797, so 6807, 6817, ...).
- `IOS_SIM_DRIVER_PORT`: base for the Maestro iOS driver port that `maestro hierarchy` uses; slot n uses `IOS_SIM_DRIVER_PORT + n` (default 22100, so 22101, 22102, ...). Without it every slot shares Maestro's fixed 22087, and with two sims one slot can read the other's screen.
- `IOS_SIM_MODELS`: local speech models for `dictation-restart` (default
  `~/code/paseo-sim/models/local-speech`). Nothing downloads them: copy
  `sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8/` and `silero-vad/` once from a daemon's
  `models/local-speech`. The run grants the app the microphone (`simctl privacy`); the simulator
  records from the Mac's default input, so silence is fine for this check.

## Nightly (on the Mac)

```sh
test/ios-sim/mac/install-nightly.sh --repo <clone with origin> --hour 3 \
  --notify-ssh <host> --notify-cmd '<command that takes the message as its last argument>'
```

This installs a launchd agent, `local.dinobot.ios-sim-nightly`, for the logged-in user. Every night
at the given hour it:

- fetches `origin/next` in the clone;
- runs the layer into `$IOS_SIM_ROOT/nightly/<date>/`;
- on a failure, runs the notify command over ssh with one line;
- sends nothing when the run passes or is not run (on battery, or the lock held), and logs that.

It keeps 30 days of nightly results; the last run's tree stays in its slot's `$IOS_SIM_ROOT/sim<n>` (see Pruning).

### Removing it

```sh
test/ios-sim/mac/uninstall-nightly.sh
```

This does exactly three things:

1. `launchctl bootout gui/$(id -u)/local.dinobot.ios-sim-nightly`
2. `rm ~/Library/LaunchAgents/local.dinobot.ios-sim-nightly.plist`
3. `rm $IOS_SIM_ROOT/bin/nightly.sh $IOS_SIM_ROOT/nightly.env`

Results, baselines and the simulator are kept. To remove those too:
`rm -rf $IOS_SIM_ROOT; xcrun simctl delete dinobot-ios-sim-base dinobot-ios-sim-1 dinobot-ios-sim-2`.

## Tests

`node --test test/ios-sim.test.mjs` covers the parts that run without a Mac: PNG coding,
comparison, the text check, the proxy, deep links, the flows and the scripts' syntax.
