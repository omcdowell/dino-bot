# Perf freeze gate

Freezes the daemon, app and wire costs at today's numbers, so a change that makes them worse fails
the merge. Every measurement runs the real production module on a fixed synthetic workload
(`fixtures.ts`); nothing is a re-typed copy.

```sh
cd paseo && npm run build:server   # the module counts and cold starts read the built dist
npm run perf:check                 # ~30 s; exit 1 on any breach
npm run perf:ratchet               # 5 runs; lowers baselines that improved, never raises
npm run perf:calibrate -- --force  # 10 runs; rewrites baseline.json with spreads (reviewed change)
```

`perf.mjs` runs `collect.perf.ts` through vitest (`vitest.perf.config.ts`: the app's aliases plus
`@server`, one worker) and compares its JSON with `baseline.json`.

## Gates

| Gate     | Metrics                                                                     | Fails when                                 |
| -------- | --------------------------------------------------------------------------- | ------------------------------------------ |
| `x1.00`  | bytes, round trips, module counts, dependency counts, bad3g estimate        | any increase; a new zero-import dependency |
| `x1.05`  | a timing whose slowest of 10 calibration runs was within 2.5% of the median | more than 5% over the baseline             |
| `report` | any other timing                                                            | never; printed for the reviewer            |

No retries and no confirmation run: a check that fails once has failed, and a flaky check is a bug
in the check. That is why a timing is gated only when its calibrated spread leaves twice the room
it needs; the rest stay report-only until they are made steadier.

Each timing is CPU time (`process.cpuUsage`, user + system), not wall time: the fastest batch after
a warm-up, or the fastest of 7 for fresh processes. Load from other processes only makes a sample
slower, so the minimum follows the code. The baseline of a timing is the median of those values
across the calibration runs.

At the first calibrations (10 runs each on a shared host at load 3 to 4) no timing met the 2.5%
rule: the best was +3.2% over the median, and 40 samples per timing came out worse. The committed
baseline was calibrated while the load rose to 17, and its timings spread 30% to 70%. Every timing
is `report` today. To gate timings, re-calibrate on a quiet machine; the calibration promotes the
ones that qualify.

When a change makes a metric better, run `perf:ratchet` and commit `baseline.json` in the same
change. A deliberate increase (a feature that has to cost something) is a `calibrate --force` with
the reason in the commit message.

## Metrics

- `deps.*`: unique direct runtime dependencies over the 12 shipped `package.json` files, and the
  ones no source file imports (`deps.ts`; config-only packages such as Expo plugins are listed too).
- `daemon.bootModules`, `cli.versionModules`: modules node loads to import the daemon entry and to
  run `paseo --version`, counted with a `module.registerHooks` load hook.
- `wire.inband.*`, `wire.carrier.*` (`wire-trace.ts`): a reconnect over the real Noise channels
  with the real uplink deflate and downlink CompactV2 + zstd: hello, server_info,
  fetch_agents_request, a 200-agent snapshot. `bad3gMs` applies `test/lab/profiles.json` bad3g
  (RTT and link rate) to those round trips and bytes. TCP, TLS and retransmits are left to the
  network lab (`test/lab`), whose budgets measure real links.
- `app.*`, `highlight.*`, `server.*`, `protocol.*`: render, diff, highlight, timeline, search,
  sync and send-queue hot paths.
- `daemon.bootImport`, `cli.version`, `highlight.coldImport`: fresh-process cold starts.
