# Network lab and user journeys

The lab runs the real daemon (built `paseo/packages/server/dist`, mock provider, direct E2EE
required, password on) and a client in two Docker containers on a private bridge network, with
`tc netem` on both ends. Each journey and profile gets its own pair of containers, so cases run in
parallel and cannot disturb each other. Nothing outside Docker is touched: homes live in
`./.test-tmp-lab-<run>/` and every container and network carries the label `dinolab.run=<run>`,
removed on exit.

Needs Docker, and the server and client builds:
`(cd paseo && npm run build:server-deps && npm run build --workspace=@getpaseo/server)`. The first
run builds the `dinobot-lab:1` image (Ubuntu and iproute2; Node is mounted from the host).

```sh
node test/lab/lab.mjs journeys                      # J2-J4: the merge gate (~35 s)
node test/lab/lab.mjs journeys --gate release       # every journey; shells report SKIP
node test/lab/lab.mjs journeys --only J3 --out j.json
node test/lab/lab.mjs bench --out results.json      # C3 wire and latency on lan, mobile, bad3g
node test/lab/size-report.mjs --ios-export DIR --web-export DIR --linux-tarball F --mac-tarball F
node --test test/lab-c3.test.mjs                    # the C3 rules and lab shape, no Docker
```

`journeys` prints TAP and exits 1 on any failure. `bench` and `size-report` exit 1 when a C3
ceiling is breached.

## Profiles

`profiles.json`. Netem runs on both veths, so the round trip is twice the delay.

| Profile  | netem (each way)                   | RTT    |
| -------- | ---------------------------------- | ------ |
| `lan`    | 2.5 ms                             | 5 ms   |
| `mobile` | 132.5 ms, 1% loss                  | 265 ms |
| `bad3g`  | 150 ms, 5% loss, 750 kbit/s        | 300 ms |
| `loss5`  | 132.5 ms, 5% loss                  | 265 ms |

Loss is random unless a journey sets `deterministicLoss: true` (J11): then each container drops every
20th arriving data packet (5%) on ingress instead. A journey that compares two windows of one stream
needs this, because random loss puts a different number of TCP retransmit stalls in each window.
The drop is on ingress because a drop on the sender's egress is reported to its own TCP, which
resends at once.

Each lab's bridge network is `--internal`: the containers reach each other and nothing else, so no
download (a fresh home's speech models, an update check) can share the shaped link. The daemon also
runs with dictation and voice mode off, so it does not start that download at all.

## Contract C3

`budgets.json`. A `ceiling` fails the check. A `target` is where the rebuild is heading: it is
reported as `over-target` and not enforced. When a unit reaches a target, lower the ceiling to it in
the same change. A measurement that is missing counts as a failure. Sizes are decimal bytes.

## Journeys

| Id  | Gate    | What it proves                                                          |
| --- | ------- | ----------------------------------------------------------------------- |
| J1  | release | shell: fresh install, pair by QR, first reply (needs the R3/R5 manifest) |
| J2  | merge   | send: first token and done within budget, no gaps, stored once          |
| J3  | merge   | 10 s blackout mid-stream: the visible reply resumes with no gaps or repeats |
| J4  | merge   | compose offline: the outbox drains on reconnect, each message once, in order |
| J5  | release | shell: a permission prompt reaches the phone while history loads        |
| J11 | release | a photo upload during a stream delays tokens by at most 1 RTT: per trial, the p90 delay from the daemon's emit against the same stream outside the upload; gated on the median of 5 trials (one lab, 5 client runs, ~3.5 min per profile), because one trial's p90 has a loss-recovery tail that fails unchanged code now and then |
| J12 | release | link drop mid-upload: the retry resumes from the daemon's offset, file intact |
| J13 | release | 10 s blackout mid-stream, network back: time until a new send is accepted |
| J14 | release | short drop with a send queued in it: the send lands without the verify stall |
| J15 | release | 4 agents streaming beside the open chat: its word lateness from the daemon's emit time (p50/p90; the daemon's own slip reported apart), every reply whole |
| J16 | release | socket reset with the link up (NAT expiry, daemon restart): time until back and a send is accepted, bytes |

Rollback runs: `LAB_SRV_ENV=K=V,K2=V2` adds daemon env; `LAB_CLIENT_CFG='{"uploadAcks":false}'`
merges into the client's `DaemonClient` config.

A journey is a module in `journeys/` exporting `{ id, title, gate, profiles, run(ctx) }` (or
`skip: "<reason>"` for a shell). `run` gets a driver, a link and the budgets, and returns
`{ failures, metrics }`.

## Drivers: the iOS simulator hook

Journeys reach the app only through the driver interface in `driver/interface.mjs`, never through
Playwright, the `DaemonClient` or a simulator directly. Link control (`down()`/`up()`, and
`reset(host)` for J16) is a separate object. Today's driver, `driver/client-driver.mjs`, is the
real `@getpaseo/client` configured as the phone app configures it, plus the app's outbox,
reconnect catch-up and sequence gate in their smallest form.

To add the simulator layer: write `driver/simulator-driver.mjs` with the same methods (driving the
app on the simulator), supply a link for the host's network conditioner, and pass both to the same
journey modules. `assertDriver()` checks the methods; `test/lab-c3.test.mjs` pins the list.

Wait on settled state, not on a single live event: a `turn_completed` sent while the socket is
being replaced is not replayed to the timeline observation, so J3 and J4 wait for the chat status
(`chatStatus`) and the transcript.

## Removing it

The lab is self-contained: delete `test/lab/` and `test/lab-c3.test.mjs`, and take `journeys` out of
`NV_SUITES` (and `journeys-release` out of `NV_RELEASE_SUITES`) in the merge gate.
