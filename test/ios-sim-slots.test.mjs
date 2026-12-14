// The iOS simulator layer's parallel runs and transfers, without a Mac: the sim slots, the build
// lock and the per-commit app cache (test/ios-sim/mac/slots.sh, with a stand-in for macOS shlock),
// Maestro's simulator-log drop, and run.sh end to end against a stand-in "Mac" (an ssh that runs
// the command here, and a commit whose run-on-mac.sh only writes results).
//   node --test test/ios-sim-slots.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { randomBytes } from "node:crypto";
import { dropSimulatorLogs, firstJsonObject } from "./ios-sim/lib/maestro.mjs";
import { mergeShards, splitIds, WEIGHTS } from "./ios-sim/merge-shards.mjs";

const DIR = join(import.meta.dirname, "ios-sim");
const REPO = join(import.meta.dirname, "..");
const TMP = join(REPO, ".test-tmp-ios-sim-slots");
const BIN = join(TMP, "bin");
// The children's environment: this process's, minus the caller's own iOS sim settings. A gate run
// with IOS_SIM_SHARDS=2 (or a slot count, a root) in its environment must test the same thing.
const BASE_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("IOS_SIM_")));

// shlock as on macOS: takes <file> for <pid> when it is absent or its holder is dead, atomically.
const SHLOCK = `#!/bin/bash
f="" p=""
while [ $# -gt 0 ]; do case $1 in -f) f=$2; shift 2 ;; -p) p=$2; shift 2 ;; *) shift ;; esac; done
t="$f.tmp.$$"; echo "$p" > "$t"
if ln "$t" "$f" 2>/dev/null; then rm -f "$t"; exit 0; fi
old=$(cat "$f" 2>/dev/null)
if [ -n "$old" ] && kill -0 "$old" 2>/dev/null; then rm -f "$t"; exit 1; fi
rm -f "$f"; if ln "$t" "$f" 2>/dev/null; then rm -f "$t"; exit 0; fi
rm -f "$t"; exit 1
`;

before(() => {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(BIN, { recursive: true });
  writeFileSync(join(BIN, "shlock"), SHLOCK);
  chmodSync(join(BIN, "shlock"), 0o755);
});
after(() => rmSync(TMP, { recursive: true, force: true }));

/** Runs bash with slots.sh sourced; env on top of a PATH that has the shlock stand-in. */
function slots(script, env = {}) {
  const r = spawnSync("bash", ["-c", `. "${join(DIR, "mac", "slots.sh")}"; ${script}`], {
    encoding: "utf8",
    env: { ...BASE_ENV, PATH: `${BIN}:${process.env.PATH}`, SIM_POLL: "1", ...env },
  });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr };
}
/** A pid that is certainly dead: a process that has exited. */
function deadPid() {
  const r = spawnSync("bash", ["-c", "echo $$"], { encoding: "utf8" });
  return Number(r.stdout.trim());
}
const LIVE = process.pid;
const LIVE2 = process.ppid;

describe("sim slots", () => {
  it("hands out up to IOS_SIM_MAX_PARALLEL slots (default 3), each once, and never breaks a live one", () => {
    const root = join(TMP, "s1");
    assert.equal(slots(`sim_try_slot "${root}" ${LIVE}`).out, "1");
    assert.equal(slots(`sim_try_slot "${root}" ${LIVE2}`).out, "2");
    assert.equal(slots(`sim_try_slot "${root}" ${LIVE}`).out, "3");
    const fourth = slots(`sim_take_slot "${root}" ${LIVE} 0`);
    assert.equal(fourth.code, 1, "all three slots are held by live processes");
    assert.equal(readFileSync(join(root, "slots", "1.lock"), "utf8").trim(), String(LIVE), "the holder is unchanged");
    assert.deepEqual(slots(`sim_busy "${root}"`).out.split("\n"), [`1:${LIVE}`, `2:${LIVE2}`, `3:${LIVE}`]);
    assert.equal(slots(`sim_take_slot "${root}" ${LIVE} 0`, { IOS_SIM_MAX_PARALLEL: "2" }).code, 1, "a lower limit hands out none of the others");
    assert.equal(slots(`sim_try_slot "${root}" ${LIVE}`, { IOS_SIM_MAX_PARALLEL: "4" }).out, "4", "a higher limit opens slot 4");
    for (const bad of ["0", "x", ""]) assert.equal(slots("sim_max", { IOS_SIM_MAX_PARALLEL: bad }).out, "3", `"${bad}" falls back to the default`);
  });

  it("takes over a slot whose holder died, and releases only its own", () => {
    const root = join(TMP, "s2");
    mkdirSync(join(root, "slots"), { recursive: true });
    writeFileSync(join(root, "slots", "1.lock"), `${deadPid()}\n`);
    assert.equal(slots(`sim_try_slot "${root}" ${LIVE}`).out, "1", "a dead holder's slot is free");
    slots(`sim_release_slot "${root}" 1 ${LIVE2}`);
    assert.ok(existsSync(join(root, "slots", "1.lock")), "someone else's release leaves it");
    slots(`sim_release_slot "${root}" 1 ${LIVE}`);
    assert.ok(!existsSync(join(root, "slots", "1.lock")), "the holder's release removes it");
  });

  it("five runs starting at once get three distinct slots; the others are told no", async () => {
    const root = join(TMP, "s3");
    // Each contender is a live bash that holds its slot with its own pid until every one has tried
    // (an exited holder's slot would be free again).
    const procs = [];
    let tried = 0;
    const runs = Array.from({ length: 5 }, () => new Promise((resolve) => {
      const c = spawn("bash", ["-c", `. "${join(DIR, "mac", "slots.sh")}"; if n=$(sim_try_slot "${root}" $$); then echo "got $n"; else echo no; fi; read -r _`], {
        env: { ...BASE_ENV, PATH: `${BIN}:${process.env.PATH}` },
      });
      procs.push(c);
      let out = "";
      c.stdout.on("data", (d) => {
        out += d;
        if (out.endsWith("\n") && ++tried === 5) for (const p of procs) p.stdin.end("\n");
      });
      c.on("exit", () => resolve(out.trim()));
    }));
    const outs = await Promise.all(runs);
    const got = outs.filter((o) => o.startsWith("got")).sort();
    assert.deepEqual(got, ["got 1", "got 2", "got 3"], outs.join(" | "));
  });

  it("waits for a slot up to the given seconds and takes it once freed", async () => {
    const root = join(TMP, "s4");
    assert.equal(slots(`sim_try_slot "${root}" ${LIVE}; sim_try_slot "${root}" ${LIVE}`).out, "1\n2");
    const waiter = spawn("bash", ["-c", `. "${join(DIR, "mac", "slots.sh")}"; echo trying; sim_take_slot "${root}" $$ 60`], {
      env: { ...BASE_ENV, PATH: `${BIN}:${process.env.PATH}`, SIM_POLL: "1", IOS_SIM_MAX_PARALLEL: "2" },
    });
    let out = "";
    waiter.stdout.on("data", (d) => {
      out += d;
      if (out === "trying\n") rmSync(join(root, "slots", "2.lock")); // freed while it waits
    });
    const code = await new Promise((r) => waiter.on("exit", r));
    assert.equal(code, 0);
    assert.equal(out, "trying\n2\n");
  });

  it("gives each slot its own port (never the old runners' 6797), tree and simulator", () => {
    const r = slots('for n in 1 2 3; do echo "$(sim_port $n) $(sim_tree /r $n) $(sim_name $n)"; done');
    assert.deepEqual(r.out.split("\n"), ["6807 /r/sim1 dinobot-ios-sim-1", "6817 /r/sim2 dinobot-ios-sim-2", "6827 /r/sim3 dinobot-ios-sim-3"]);
    assert.equal(slots("sim_port 1", { IOS_SIM_PORT: "7000" }).out, "7010");
    assert.equal(slots("echo $(sim_driver_port 1) $(sim_driver_port 2)").out, "22101 22102", "each slot its own Maestro driver port, never 22087");
  });
});

describe("build lock and app cache", () => {
  it("the build lock: a live holder is never broken, a dead one is taken over, release is the holder's", () => {
    const lock = join(TMP, "b1", ".paseo-build.lock");
    mkdirSync(join(TMP, "b1"), { recursive: true });
    writeFileSync(lock, `${LIVE2}\n`);
    assert.equal(slots(`sim_take_build_lock "${lock}" ${LIVE} 0`).code, 1);
    assert.equal(readFileSync(lock, "utf8").trim(), String(LIVE2));
    writeFileSync(lock, `${deadPid()}\n`);
    assert.equal(slots(`sim_take_build_lock "${lock}" ${LIVE} 0`).code, 0);
    slots(`sim_release_build_lock "${lock}" ${LIVE2}`);
    assert.ok(existsSync(lock));
    slots(`sim_release_build_lock "${lock}" ${LIVE}`);
    assert.ok(!existsSync(lock));
  });

  it("waiting to build: the lock when it frees, or this commit's app as soon as another run has cached it", () => {
    const root = join(TMP, "w1");
    const lock = join(TMP, "w1", ".paseo-build.lock");
    const built = join(TMP, "w1-dd", "Paseo.app");
    mkdirSync(built, { recursive: true });
    mkdirSync(root, { recursive: true });
    writeFileSync(join(built, "Info.plist"), "plist");
    writeFileSync(lock, `${LIVE2}\n`);
    // Held by a live pid, nothing cached: gives up after the wait, the lock untouched.
    assert.equal(slots(`sim_build_lock_or_cache "${root}" c1 own "${lock}" ${LIVE} 0`).code, 1);
    // The app turns up while waiting (stand-in sleep: the other run stores it): taken, no lock.
    const r = slots(`sleep() { sim_store_app "${root}" c1 own "${built}" >/dev/null; }; sim_build_lock_or_cache "${root}" c1 own "${lock}" ${LIVE} 600`);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, join(root, "apps", "c1-own", "Paseo.app"));
    assert.equal(readFileSync(lock, "utf8").trim(), String(LIVE2), "the other holder keeps its lock");
    // IOS_SIM_APP_CACHE=0: the cache is not looked at, only the lock counts.
    assert.equal(slots(`sim_build_lock_or_cache "${root}" c1 own "${lock}" ${LIVE} 0`, { IOS_SIM_APP_CACHE: "0" }).code, 1);
    // A free lock is taken.
    writeFileSync(lock, `${deadPid()}\n`);
    assert.equal(slots(`sim_build_lock_or_cache "${root}" c2 own "${lock}" ${LIVE} 0`).out, "lock");
    assert.equal(readFileSync(lock, "utf8").trim(), String(LIVE));
  });

  it("an app stored for a commit is found for that commit and flavour only; IOS_SIM_APP_CACHE=0 ignores it", () => {
    const root = join(TMP, "a1");
    const built = join(TMP, "a1-dd", "Paseo.app");
    mkdirSync(built, { recursive: true });
    writeFileSync(join(built, "Info.plist"), "plist");
    const stored = slots(`sim_store_app "${root}" abc123 own "${built}"`);
    assert.equal(stored.code, 0, stored.err);
    assert.equal(stored.out, join(root, "apps", "abc123-own", "Paseo.app"));
    assert.equal(readFileSync(join(stored.out, "Info.plist"), "utf8"), "plist");
    assert.equal(slots(`sim_cached_app "${root}" abc123 own`).out, stored.out);
    assert.equal(slots(`sim_cached_app "${root}" abc123 public`).code, 1, "another flavour is another app");
    assert.equal(slots(`sim_cached_app "${root}" def456 own`).code, 1, "another commit is another app");
    assert.equal(slots(`sim_cached_app "${root}" "" own`).code, 1, "no commit, no cache");
    assert.equal(slots(`sim_cached_app "${root}" abc123 own`, { IOS_SIM_APP_CACHE: "0" }).code, 1);
    assert.equal(slots(`sim_last_app "${root}" own`).out, stored.out, "the last built app, for IOS_SIM_REUSE_APP");
    // A copy that never finished (no app-name, or no Info.plist) is not an app.
    mkdirSync(join(root, "apps", "half-own", "Paseo.app"), { recursive: true });
    assert.equal(slots(`sim_cached_app "${root}" half own`).code, 1);
    writeFileSync(join(root, "apps", "half-own", "app-name"), "Paseo.app\n");
    assert.equal(slots(`sim_cached_app "${root}" half own`).code, 1);
    assert.deepEqual(readdirSync(join(root, "apps")).filter((f) => f.includes(".tmp.")), [], "no temporary folder is left");
  });
});

describe("simslim", () => {
  // A stand-in simslim: logs each call to <dir>/calls; `verify` exits as <dir>/verify-rc says (default 0),
  // `on` as <dir>/on-rc says (default 0).
  const SL = join(TMP, "simslim-bin");
  const CALLS = join(SL, "calls");
  before(() => {
    mkdirSync(SL, { recursive: true });
    writeFileSync(join(SL, "simslim"), `#!/bin/bash\necho "$*" >> "${CALLS}"\nd="${SL}"\ncase $1 in verify) exit $(cat "$d/verify-rc" 2>/dev/null || echo 0) ;; on) exit $(cat "$d/on-rc" 2>/dev/null || echo 0) ;; measure) echo "$2: 99 processes, 2.00 GB memory footprint (phys_footprint)" ;; esac\n`);
    chmodSync(join(SL, "simslim"), 0o755);
  });
  const calls = () => (existsSync(CALLS) ? readFileSync(CALLS, "utf8").trim().split("\n") : []);
  const reset = (files = {}) => {
    for (const f of ["calls", "verify-rc", "on-rc"]) rmSync(join(SL, f), { force: true });
    for (const [f, v] of Object.entries(files)) writeFileSync(join(SL, f), v);
  };
  const withSlim = (script, env = {}) => slots(script, { PATH: `${SL}:${BIN}:/usr/bin:/bin`, ...env });
  const PROFILE = join(DIR, "mac", "simslim.json");

  it("the committed profile keeps widgets and push, like the Mac's fleet profile", () => {
    const p = JSON.parse(readFileSync(PROFILE, "utf8"));
    assert.deepEqual(p.except, ["widgets"]);
    assert.deepEqual(p.keep, ["com.apple.apsd"]);
    assert.equal(withSlim("sim_slim_profile").out, PROFILE);
  });

  it("slims a shut-down simulator once per udid and profile, keeping it shut down", () => {
    const root = join(TMP, "sl1");
    reset();
    assert.equal(withSlim(`sim_slim_shutdown "${root}" 1 U1`).out, "slimmed");
    assert.deepEqual(calls(), [`on U1 --profile ${PROFILE} --preserve-boot-state`]);
    assert.equal(withSlim(`sim_slim_shutdown "${root}" 1 U1`).out, "slim", "the marker says it is slim: no second call");
    assert.equal(calls().length, 1);
    assert.equal(withSlim(`sim_slim_shutdown "${root}" 1 U2`).out, "slimmed", "a recreated simulator (new udid) is slimmed again");
    const other = join(TMP, "sl1-profile.json");
    writeFileSync(other, '{ "except": ["widgets", "photos"] }\n');
    assert.equal(withSlim(`sim_slim_shutdown "${root}" 1 U2`, { IOS_SIM_SIMSLIM_PROFILE: other }).out, "slimmed", "a changed profile is applied again");
    assert.equal(calls().at(-1), `on U2 --profile ${other} --preserve-boot-state`);
    assert.equal(withSlim(`sim_slim_shutdown "${root}" 2 U2`, { IOS_SIM_SIMSLIM_PROFILE: other }).out, "slimmed", "each slot has its own marker");
  });

  it("a failed slim leaves no marker and never fails the run; IOS_SIM_SIMSLIM=0 and a missing simslim skip it", () => {
    const root = join(TMP, "sl2");
    reset({ "on-rc": "3" });
    const r = withSlim(`sim_slim_shutdown "${root}" 1 U1`);
    assert.equal(r.code, 0);
    assert.equal(r.out, "failed");
    assert.match(r.err, /runs stock/);
    assert.ok(!existsSync(join(root, "slots", "1.simslim")));
    reset();
    assert.equal(withSlim(`sim_slim_shutdown "${root}" 1 U1; sim_slim_verify "${root}" 1 U1`, { IOS_SIM_SIMSLIM: "0" }).out, "off\noff");
    assert.deepEqual(calls(), [], "IOS_SIM_SIMSLIM=0: simslim is not called");
    const missing = slots(`sim_simslim() { return 1; }; sim_slim_shutdown "${root}" 1 U1; sim_slim_verify "${root}" 1 U1`);
    assert.equal(missing.code, 0);
    assert.equal(missing.out, "missing\nmissing");
    assert.match(missing.err, /warning: simslim not installed/);
  });

  it("after boot: verified when the overrides match, slimmed for this boot (--no-reboot) when they drifted", () => {
    const root = join(TMP, "sl3");
    reset();
    assert.equal(withSlim(`sim_slim_verify "${root}" 1 U1`).out, "verified");
    assert.deepEqual(calls(), [`verify U1 --profile ${PROFILE}`]);
    reset({ "verify-rc": "1" });
    assert.equal(withSlim(`sim_slim_verify "${root}" 1 U1`).out, "repaired");
    assert.deepEqual(calls(), [`verify U1 --profile ${PROFILE}`, `on U1 --no-reboot --profile ${PROFILE}`]);
    assert.equal(withSlim(`sim_slim_shutdown "${root}" 1 U1`).out, "slim", "the repair is stored: the next run needs no slim");
    reset({ "verify-rc": "1", "on-rc": "1" });
    assert.equal(withSlim(`sim_slim_verify "${root}" 1 U1`).out, "failed");
    assert.ok(!existsSync(join(root, "slots", "1.simslim")), "a failed repair drops the marker: the next run slims again");
    assert.equal(withSlim("sim_measure U1").out, "99 processes, 2.00 GB memory footprint (phys_footprint)");
  });

  it("run-on-mac.sh slims while shut down, before erase, verifies after boot and records it", () => {
    const s = readFileSync(join(DIR, "mac", "run-on-mac.sh"), "utf8");
    const i = (x) => { const k = s.indexOf(x); assert.ok(k > 0, x); return k; };
    assert.ok(i("sim_slim_shutdown") < i('simctl erase "$UDID"'));
    assert.ok(i('simctl bootstatus "$UDID"') < i("sim_slim_verify"));
    assert.ok(i("sim_slim_verify") < i('simctl install "$UDID"'));
    assert.match(s, /"simslim":"%s"/);
    assert.match(readFileSync(join(DIR, "run.sh"), "utf8"), /IOS_SIM_SIMSLIM IOS_SIM_SIMSLIM_PROFILE/, "run.sh passes the settings on");
  });
});

describe("maestro", () => {
  it("drops the simulator-wide log of a flow's debug output, nothing else", () => {
    const d = join(TMP, "m1", "flow-001-pair");
    mkdirSync(join(d, ".maestro", "tests", "t", "pair", "logs"), { recursive: true });
    mkdirSync(join(d, ".maestro", "tests", "t", "pair", "screenshots"), { recursive: true });
    writeFileSync(join(d, ".maestro", "tests", "t", "pair", "logs", "device-simulator.log"), "x".repeat(1000));
    writeFileSync(join(d, ".maestro", "tests", "t", "pair", "logs", "device-xctest.log"), "keep");
    writeFileSync(join(d, ".maestro", "tests", "t", "pair", "screenshots", "s.png"), "png");
    assert.equal(dropSimulatorLogs(d), 1);
    assert.ok(!existsSync(join(d, ".maestro", "tests", "t", "pair", "logs", "device-simulator.log")));
    assert.ok(existsSync(join(d, ".maestro", "tests", "t", "pair", "logs", "device-xctest.log")));
    assert.ok(existsSync(join(d, ".maestro", "tests", "t", "pair", "screenshots", "s.png")));
    assert.equal(dropSimulatorLogs(join(TMP, "m1", "missing")), 0);
  });
  it("a passed flow's simulator log is dropped, a failed flow keeps it", () => {
    const s = readFileSync(join(DIR, "lib", "maestro.mjs"), "utf8");
    assert.match(s, /if \(ok\) dropSimulatorLogs\(/);
  });
});

describe("run.sh against a stand-in Mac", () => {
  // ssh that runs the command here (options and host skipped; -O exit is a no-op).
  const SSH = `#!/bin/bash
while [ $# -gt 0 ]; do
  case $1 in
    -O) exit 0 ;;
    -o|-S|-i|-p|-l|-F) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
shift
echo "$*" >> "$SSH_LOG"
exec bash -c "$*"
`;
  // The commit's Mac-side runner: writes what a real run writes, big enough for a parallel copy.
  const STUB = `#!/bin/bash
SRC="" OUT="" ONLY=""
while [ $# -gt 0 ]; do case $1 in --src) SRC=$2; shift 2 ;; --out) OUT=$2; shift 2 ;; --only) ONLY=$2; shift 2 ;; *) shift ;; esac; done
cd "$OUT" || exit 2
mkdir -p screens maestro/flow-001-pair/logs work/daemon-home
head -c 3000000 /dev/urandom > screens/home.png
echo flow > maestro/flow-001-pair/logs/device-xctest.log
head -c 500000 /dev/urandom > maestro/flow-001-pair/logs/device-simulator.log
echo log > device.log; echo log > xcodebuild.log; echo secret > work/daemon-home/x
cat "$SRC/COMMIT" > commit-seen
rc=$(cat "$SRC/test/ios-sim/mac/want-exit")
if [ "$rc" = 0 ]; then echo "ios-sim ok: stub" > summary.txt; else echo "ios-sim FAILED: stub" > summary.txt; fi
node -e 'const [only, rc] = process.argv.slice(1); const ids = only ? only.split(",") : ["J2"];
  const x = (id) => ({ id, ok: rc === "0", failures: rc === "0" ? [] : ["stub failure"] });
  console.log(JSON.stringify({ startedAt: "a", finishedAt: "b", journeys: ids.filter((i) => /^J/.test(i)).map(x), checks: ids.filter((i) => !/^J/.test(i)).map(x),
    screens: [{ name: "home", png: "screens/home.png", compare: { ok: true }, text: { ok: true } }], errors: [] }));' "$ONLY" "$rc" > results.json
printf '{"commit":"%s","slot":1}\n' "$(cat "$SRC/COMMIT")" > tools.json
echo "$rc" > exit
`;
  let repo, env;
  before(() => {
    const ssh = join(BIN, "ssh");
    writeFileSync(ssh, SSH);
    chmodSync(ssh, 0o755);
    repo = join(TMP, "repo");
    mkdirSync(join(repo, "test", "ios-sim", "mac"), { recursive: true });
    writeFileSync(join(repo, "test", "ios-sim", "mac", "run-on-mac.sh"), STUB);
    writeFileSync(join(repo, "test", "ios-sim", "mac", "want-exit"), "0\n");
    writeFileSync(join(repo, "big.bin"), randomBytes(200_000));
    writeFileSync(join(repo, "test", "ios-sim", "merge-shards.mjs"), readFileSync(join(DIR, "merge-shards.mjs")));
    const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" });
    git("init", "-q");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "pass");
    writeFileSync(join(repo, "test", "ios-sim", "mac", "want-exit"), "1\n");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qam", "fail");
    mkdirSync(join(TMP, "home"), { recursive: true });
    env = {
      ...BASE_ENV,
      PATH: `${BIN}:${process.env.PATH}`,
      HOME: join(TMP, "home"),
      IOS_SIM_ROOT: join(TMP, "macroot"),
      IOS_SIM_POLL: "1",
      SSH_LOG: join(TMP, "ssh.log"),
      TMPDIR: TMP,
    };
  });
  const runSh = (ref, results) => spawnSync("bash", [join(DIR, "run.sh"), "--repo", repo, "--ref", ref, "--results", results], { encoding: "utf8", env });
  const files = (d) => readdirSync(d, { recursive: true }).map(String).sort();

  it("a pass: the tree goes as an rsync delta, only the light results come back, in parallel and checked", () => {
    const res = join(TMP, "results-pass");
    const r = runSh("HEAD~1", res);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /tree sent \(rsync delta\)/);
    const [stamp] = readdirSync(res);
    const d = join(res, stamp);
    const sha = execFileSync("git", ["-C", repo, "rev-parse", "HEAD~1"], { encoding: "utf8" }).trim();
    assert.equal(readFileSync(join(d, "commit-seen"), "utf8").trim(), sha, "the Mac ran exactly that commit's tree");
    const got = files(d);
    for (const f of ["summary.txt", "results.json", "screens/home.png", "exit", "host-timings.txt", "mac-results.txt"]) assert.ok(got.includes(f), `${f} came back: ${got}`);
    for (const f of ["maestro", "device.log", "xcodebuild.log", "work"]) assert.ok(!got.includes(f), `${f} stays on the Mac on a pass`);
    const t = readFileSync(join(d, "host-timings.txt"), "utf8");
    assert.match(t, /copied \d+ bytes zstd, 4 stream\(s\)/, "a multi-MB archive comes in 4 streams");
    for (const k of ["upload_s", "mac_run_s", "copy_s", "total_s"]) assert.match(t, new RegExp(`^${k} \\d+$`, "m"));
    const macRuns = readdirSync(join(TMP, "macroot", "results")).filter((n) => n.startsWith(`${stamp}-`));
    assert.equal(macRuns.length, 1, "the Mac folder is the host stamp plus a run suffix");
    assert.ok(existsSync(join(TMP, "macroot", "sent", "COMMIT")) && !existsSync(join(TMP, "macroot", "sent.lock")), "the upload base is refreshed and its lock released");
    assert.ok(!existsSync(join(TMP, "macroot", "results", macRuns[0], "results.tar.zst")), "the archive is removed on the Mac");
    assert.ok(existsSync(join(TMP, "macroot", "results", macRuns[0], "maestro")), "the full results stay on the Mac");
    assert.ok(existsSync(join(TMP, "macroot", "sent", "COMMIT")), "the next upload's base is kept");
    assert.ok(!existsSync(join(TMP, "macroot", "src", stamp)), "the sent tree is removed");
  });

  it("a failure: maestro logs, device.log and xcodebuild.log come back too, never the simulator-wide log", () => {
    const res = join(TMP, "results-fail");
    writeFileSync(env.SSH_LOG, "");
    const r = runSh("HEAD", res);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    const [stamp] = readdirSync(res);
    const got = files(join(res, stamp));
    for (const f of ["maestro/flow-001-pair/logs/device-xctest.log", "device.log", "xcodebuild.log", "summary.txt"]) assert.ok(got.includes(f), `${f} came back`);
    assert.ok(!got.some((f) => f.endsWith("device-simulator.log")), "Maestro's simulator-wide log stays on the Mac");
    assert.ok(!got.includes("work"), "the run's work folder stays on the Mac");
    // The second upload started from the first one's tree: rsync sent the changed file only.
    const log = readFileSync(env.SSH_LOG, "utf8");
    assert.match(log, /cp -cR '[^']*\/sent'/);
  });

  it("--shards 2: two runs of the same commit at once, merged into one results folder the gate can judge", () => {
    const res = join(TMP, "results-shards");
    const r = spawnSync("bash", [join(DIR, "run.sh"), "--repo", repo, "--ref", "HEAD~1", "--results", res, "--shards", "2", "--only", "J2,J3,steer-order,mermaid"], { encoding: "utf8", env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /in 2 shards/);
    assert.match(r.stdout, /^\[1\] /m);
    assert.match(r.stdout, /^\[2\] /m);
    const [stamp] = readdirSync(res);
    const d = join(res, stamp);
    const m = JSON.parse(readFileSync(join(d, "results.json"), "utf8"));
    assert.deepEqual([...m.journeys, ...m.checks].map((x) => x.id).sort(), ["J2", "J3", "mermaid", "steer-order"]);
    assert.equal(m.screens.length, 1, "home, taken by both shards, once");
    assert.equal(m.ok, true);
    assert.match(readFileSync(join(d, "summary.txt"), "utf8"), /^ios-sim ok: .*\(2 shards\)/);
    const sha = execFileSync("git", ["-C", repo, "rev-parse", "HEAD~1"], { encoding: "utf8" }).trim();
    assert.equal(JSON.parse(readFileSync(join(d, "tools.json"), "utf8")).commit, sha);
    assert.ok(existsSync(join(d, "screens", "home.png")));
    assert.match(readFileSync(join(d, "host-timings.txt"), "utf8"), /shard 1:[\s\S]*shard 2:[\s\S]*total_s/);
  });
});

describe("merge-shards", () => {
  const shard = (name, { code = 0, ids, ok = true, commit = "c1", errors = [], results = true }) => {
    const dir = join(TMP, "ms", name);
    mkdirSync(join(dir, "screens"), { recursive: true });
    writeFileSync(join(dir, "screens", "home.png"), name);
    writeFileSync(join(dir, "screens", `${name}.png`), name);
    writeFileSync(join(dir, "tools.json"), JSON.stringify({ commit }));
    writeFileSync(join(dir, "run.log"), name);
    const x = (id) => ({ id, ok, failures: ok ? [] : [`${id} broke`] });
    if (results) {
      writeFileSync(join(dir, "results.json"), JSON.stringify({
        startedAt: `2026-01-0${name.at(-1)}`, finishedAt: `2026-02-0${name.at(-1)}`,
        journeys: ids.filter((i) => /^J/.test(i)).map(x), checks: ids.filter((i) => !/^J/.test(i)).map(x),
        screens: [{ name: "home", compare: { ok: true }, text: { ok: true } }, { name, compare: { ok: true }, text: { ok: true } }], errors,
      }));
    }
    return { dir, code, ids };
  };
  it("splits ids into lists of about equal time, every id once", () => {
    const ids = Object.keys(WEIGHTS);
    const [a, b] = splitIds(ids, 2);
    assert.deepEqual([...a, ...b].sort(), [...ids].sort());
    const w = (l) => l.reduce((s, id) => s + WEIGHTS[id], 0);
    assert.ok(Math.abs(w(a) - w(b)) < 150, `${w(a)} vs ${w(b)}`);
    assert.deepEqual(splitIds(["x"], 3), [["x"]], "no empty shard");
  });
  it("two passing shards merge to a pass with every id, screens once, logs per shard", () => {
    const out = join(TMP, "ms", "out1");
    const code = mergeShards([shard("s1", { ids: ["J2", "steer-order"] }), shard("s2", { ids: ["J3", "mermaid"] })], out);
    assert.equal(code, 0);
    const r = JSON.parse(readFileSync(join(out, "results.json"), "utf8"));
    assert.deepEqual(r.counts, { journeys: "2/2", checks: "2/2", screens: "3/3", text: "3/3" });
    assert.equal(readFileSync(join(out, "screens", "home.png"), "utf8"), "s1");
    assert.equal(readFileSync(join(out, "shard2", "run.log"), "utf8"), "s2");
    assert.equal(r.startedAt, "2026-01-01");
    assert.equal(r.finishedAt, "2026-02-02");
  });
  it("is strict: a failure, a missing id, another commit or a shard with no results is never a pass", () => {
    assert.equal(mergeShards([shard("f1", { ids: ["J2"] }), shard("f2", { ids: ["J3"], ok: false, code: 1 })], join(TMP, "ms", "o2")), 1);
    // A shard that says it ran J3 and mermaid but has only J3.
    const s = shard("m2", { ids: ["J3"] });
    s.ids = ["J3", "mermaid"];
    assert.equal(mergeShards([shard("m1", { ids: ["J2"] }), s], join(TMP, "ms", "o3")), 1);
    assert.match(readFileSync(join(TMP, "ms", "o3", "summary.txt"), "utf8"), /mermaid did not run/);
    assert.equal(mergeShards([shard("c1", { ids: ["J2"] }), shard("c2", { ids: ["J3"], commit: "c2" })], join(TMP, "ms", "o4")), 1);
    assert.equal(mergeShards([shard("n1", { ids: ["J2"] }), shard("n2", { ids: ["J3"], code: 75, results: false })], join(TMP, "ms", "o5")), 75, "a shard not run: the whole is not run");
    assert.match(readFileSync(join(TMP, "ms", "o5", "summary.txt"), "utf8"), /^ios-sim SKIPPED/);
    assert.equal(mergeShards([shard("e1", { ids: ["J2"] }), shard("e2", { ids: ["J3"], code: 1, results: true })], join(TMP, "ms", "o6")), 1, "a shard's own non-zero exit is a failure even if its items passed");
  });
});

describe("maestro hierarchy output", () => {
  it("parses the first JSON object and ignores what Maestro prints after it", () => {
    const tree = { attributes: { text: 'a "}" and a \\ in text {' }, children: [{ attributes: { text: "x" }, children: [] }] };
    const json = JSON.stringify(tree, null, 2);
    assert.deepEqual(JSON.parse(firstJsonObject(`${json}\n}\n`)), tree);
    assert.deepEqual(JSON.parse(firstJsonObject(`${json}\n${json}`)), tree, "a tree printed twice");
    assert.deepEqual(JSON.parse(firstJsonObject(json)), tree);
    assert.throws(() => JSON.parse(firstJsonObject('{"a": [1, 2')), "a cut-off tree is still an error");
  });
});
