# iOS simulator layer

The real app, built from a commit, on an iOS simulator on the Mac: R1's journeys J2–J4, three
release checks, a screenshot of every screen compared with its baseline, and a check for text that
is clipped or wider than its box. It runs before a release (`release-next.sh`) and nightly on the
Mac, not at merge: a run takes about 20–30 minutes, most of it the build.

```sh
test/ios-sim/run.sh                       # origin/next
test/ios-sim/run.sh --ref <commit|branch> --only J2,steer-order
test/ios-sim/run.sh --update-baselines    # accept today's screens as the baselines
```

`run.sh` runs on the Linux host. It sends the commit's tree (`git archive`) to the Mac over ssh and
runs `mac/run-on-mac.sh` there, then copies the results back to `./ios-sim-results/<stamp>/`.

Exit codes: `0` pass, `1` fail, `75` not run (the Mac is on battery or the shared build lock is
held; nothing was built), `2` usage or connection problem.

## What a run does

1. **Power:** it stops (75) unless the Mac is on mains power (the charger guard if installed, then
   `pmset -g batt`).
2. **Lock:** it takes `~/code/paseo-sim/.paseo-build.lock` with `shlock`. The lock is shared with
   other build jobs. A live holder is never broken: the run stops with 75. A lock left by a dead
   process is taken over. The lock is released on exit.
   While it holds the lock, the commit's tree is synced (`rsync --delete`, `node_modules` kept) into
   one fixed checkout, `$IOS_SIM_ROOT/tree`, reused by every run: the app shows some of its paths
   (a plugin's directory), so they must not change per run, and one checkout's `node_modules` cost
   disk once, not per run. The copy sent to `src/<stamp>` is removed when the run ends, pass or
   fail; the last run's tree stays in `tree/` until the next run. Xcode builds into one
   `derived-data/`.
3. **Build:** `build/pnpm.sh install --frozen-lockfile` (pnpm-lock.yaml), the server, `expo prebuild` (own flavour; `IOS_SIM_FLAVOUR`), then `xcodebuild` Release for
   `iphonesimulator` with code signing off. It uses the Xcode that `xcode-select` points at and
   writes the version to `tools.json`. Nothing is installed (apart from pnpm itself, fetched by
   `build/pnpm.sh` through `npm exec` when the Mac has no pnpm of the pinned version), signed or uploaded.
4. **Simulator:** the layer's own simulator, `dinobot-ios-sim` (`IOS_SIM_DEVICE`, default iPhone 16
   Pro, on the newest runtime). It is created once, then on every run it is erased, booted, given a
   fixed status bar (9:41, full battery) and has the app installed.
5. **Layer** (`run-layer.mjs`):
   - a throwaway daemon on 127.0.0.1:6797 (never 6767), with mock providers and the steer fixture
     plugin, and its own home under the results folder;
   - a TCP proxy between the app and the daemon is the "link" (`lib/link-proxy.mjs`): `down()` holds
     every byte, `up()` lets them through, `cut()` resets the connections;
   - the app pairs with the daemon through the proxy (a loopback direct connection);
   - the journeys and checks run, and each one ends with a screenshot.
6. **Pruning** (`mac/prune.sh`, at the end of every run that held the lock): leftovers in `src/`
   (keeps the newest 3 and any younger than 12 h), `results/` (keeps the newest 20 and the newest
   pass; the release gate keeps its own copy on the host), and the TestFlight build scripts'
   DerivedData `../dd/dinobot-*` (keeps the newest 3). `IOS_SIM_KEEP_SRC`, `IOS_SIM_KEEP_RESULTS`,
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
| `phone-store` | R10: an offline cold start (link down, app killed) still shows the chat's title and last prompt; a draft survives an app kill; a message sent offline is delivered exactly once when the link returns. |
| `mermaid` | R6's bundle: the app boots and a mermaid block renders as a diagram. Its labels are drawn and its source is not on screen. |
| `group-chat` | fix/groupchat-blank: a group opened by link shows its messages and the composer under the chat header. With a draft typed, the composer shows Send now and no Assign toggle (GD1 S5; screen `group-chat-draft`). |
| `usage-sheet-keyboard` | A sheet opened from the composer with the keyboard up is drawn above the keyboard; the draft stays. |
| `home-sheets` | fix/archived-sheet-stack: on the bots home, open the group from its row and go Back twice, then open each "⋯" sheet (Archived, New bot, New group chat): closing it once leaves the home (OCR; stacked sheets each need a close), and the archived bot is drawn once. |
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
  for every screen (`*`) or by screen name.
- **Text check** (`lib/text-check.mjs`). It finds these kinds of problem:
  - `wider`: a text frame sticks out of its parent, or the drawn text sticks out of its frame;
  - `offscreen`: text is cut by the screen edge;
  - `clipped`: the drawn text stops at the frame edge before the text ends, with no ellipsis;
  - `truncated`: the drawn text ends in an ellipsis.

  Vision's line box can run on over an icon drawn right after a text (a message time's delivery
  tick), sometimes reading it as a symbol (`01:09 ~`). For `wider`, the drawn end is cut back to the
  text's own characters, and a box that runs into the next element on the row is not measured.
  Message times come from the wall clock and differ per run; the simulator has no clock of its own
  (only the status bar is fixed), so the check copes with that rather than a fixed clock.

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

## Settings

On the Linux host:

- `IOS_SIM_SSH`: the Mac's ssh alias (default `mac`).
- `IOS_SIM_RESULTS`: where results are copied (default `./ios-sim-results`).

On the Mac:

- `IOS_SIM_ROOT`: the work folder (default `~/code/paseo-sim/ios-sim`).
- `IOS_SIM_LOCK`: the build lock.
- `IOS_SIM_LOCK_WAIT`: seconds to wait for the lock (default 0).
- `IOS_SIM_DEVICE`: the simulator model.
- `IOS_SIM_BASELINES`: the baselines folder.
- `IOS_SIM_MAESTRO`: the path to the Maestro CLI.
- `IOS_SIM_PORT`: the daemon's port (default 6797).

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

It keeps 30 days of nightly results; the last run's tree stays in `$IOS_SIM_ROOT/tree` (see Pruning).

### Removing it

```sh
test/ios-sim/mac/uninstall-nightly.sh
```

This does exactly three things:

1. `launchctl bootout gui/$(id -u)/local.dinobot.ios-sim-nightly`
2. `rm ~/Library/LaunchAgents/local.dinobot.ios-sim-nightly.plist`
3. `rm $IOS_SIM_ROOT/bin/nightly.sh $IOS_SIM_ROOT/nightly.env`

Results, baselines and the simulator are kept. To remove those too:
`rm -rf $IOS_SIM_ROOT; xcrun simctl delete dinobot-ios-sim`.

## Tests

`node --test test/ios-sim.test.mjs` covers the parts that run without a Mac: PNG coding,
comparison, the text check, the proxy, deep links, the flows and the scripts' syntax.
