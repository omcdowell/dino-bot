// SO2: one scheduler per data dir. Two daemons on one DINOBOT_HOME (a lab or e2e daemon started
// without its own DINOBOT_HOME beside the real one) fired every schedule 2-3 times per slot, 1-4 ms
// apart: each tick read the job's state, decided the slot was due and wrote lastSlot with no lock,
// so two readers in the same few milliseconds both ran it. These tests reproduce that read race
// (the second scheduler reads the state as it was before the first one wrote it) and check the
// three guards: the owner lock, the atomic lastSlot claim, and the refusal of a daemon whose
// PASEO_HOME is not the data dir's own.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BotScheduler, type Spawned } from "../server/schedules/scheduler";
import { ScheduleFiles, type Job, type JobState } from "../server/schedules/store";
import { OwnerLock, schedulerRefusal } from "../server/schedules/owner";

const ROOT = join(process.cwd(), ".test-tmp-bot-schedules-owner");
rmSync(ROOT, { recursive: true, force: true });
after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;
function dataDir(): { env: NodeJS.ProcessEnv; dir: string } {
  const dir = join(ROOT, `h${++n}`);
  mkdirSync(dir, { recursive: true });
  return { env: { HOME: dir, DINOBOT_HOME: join(dir, ".dinobot") }, dir };
}

const job = (over: Partial<Job> = {}): Job => ({
  name: "standup",
  calendar: ["*-*-* 09:00:00 UTC"],
  command: ["/bin/true"],
  createdAt: "2026-12-20T12:00:00.000Z",
  ...over,
});

/** A second daemon's view of the same folder that read the job's state a moment before the first
 * daemon wrote it: what two schedulers ticking within the same few ms see. */
class ReadBeforeTheOtherWrote extends ScheduleFiles {
  private stale: Map<string, JobState>;
  constructor(env: NodeJS.ProcessEnv, snapshot: Record<string, JobState>) {
    super(env);
    this.stale = new Map(Object.entries(snapshot));
  }
  override state(name: string): JobState {
    const s = this.stale.get(name);
    if (s) {
      this.stale.delete(name);
      return structuredClone(s);
    }
    return super.state(name);
  }
}

function fakeSpawn(spawns: string[], who: string) {
  let pid = who === "a" ? 1000 : 2000;
  return (): Spawned => {
    spawns.push(who);
    return { pid: ++pid, exited: Promise.resolve({ code: 0, signal: null }) };
  };
}

test("two schedulers on one data dir: the 09:00 slot fires once, not once per scheduler", async () => {
  const { env } = dataDir();
  const files = new ScheduleFiles(env);
  files.save(job());
  const clock = () => new Date("2026-12-21T09:00:00.002Z");
  const spawns: string[] = [];
  const snapshot = { standup: files.state("standup") };
  const a = new BotScheduler({ files, now: clock, spawn: fakeSpawn(spawns, "a"), killGroup: () => false });
  const b = new BotScheduler({ files: new ReadBeforeTheOtherWrote(env, snapshot), now: clock, spawn: fakeSpawn(spawns, "b"), killGroup: () => false });
  await Promise.all([a.tick(), b.tick()]);
  await Promise.all([a.idle(), b.idle()]);
  assert.deepEqual(spawns, ["a"], `the slot fired ${spawns.length} times (${spawns.join(", ")})`);
  const state = files.state("standup");
  assert.equal(state.lastSlot, "2026-12-21T09:00:00.000Z");
  assert.equal(state.history.filter((r) => r.slot === state.lastSlot).length, 1, JSON.stringify(state.history));
});

test("the slot claim alone (no owner lock) still fires a slot once, and says why the other did not", async () => {
  const { env } = dataDir();
  const files = new ScheduleFiles(env);
  files.save(job());
  const clock = () => new Date("2026-12-21T09:00:00.002Z");
  const spawns: string[] = [];
  const logs: string[] = [];
  const snapshot = { standup: files.state("standup") };
  const a = new BotScheduler({ files, now: clock, spawn: fakeSpawn(spawns, "a"), killGroup: () => false, owner: null });
  const b = new BotScheduler({
    files: new ReadBeforeTheOtherWrote(env, snapshot),
    now: clock,
    spawn: fakeSpawn(spawns, "b"),
    killGroup: () => false,
    owner: null,
    log: (l) => logs.push(l),
  });
  await Promise.all([a.tick(), b.tick()]);
  await Promise.all([a.idle(), b.idle()]);
  assert.deepEqual(spawns, ["a"]);
  assert.ok(logs.some((l) => /standup: slot 2026-12-21T09:00:00.000Z already claimed by another scheduler/.test(l)), logs.join("\n"));
  // The next day's slot is claimed from the new lastSlot and fires normally (once).
  const next = () => new Date("2026-12-22T09:00:01Z");
  const c = new BotScheduler({ files, now: next, spawn: fakeSpawn(spawns, "c"), killGroup: () => false, owner: null });
  await c.tick();
  await c.idle();
  assert.deepEqual(spawns, ["a", "c"]);
});

test("owner lock: a second daemon runs nothing, says so once, and takes over when the owner stops", async () => {
  const { env } = dataDir();
  const files = new ScheduleFiles(env);
  files.save(job({ calendar: ["*-*-* *:*:00 UTC"] }));
  let clock = new Date("2026-12-21T09:00:01Z");
  const spawns: string[] = [];
  const logsA: string[] = [];
  const logsB: string[] = [];
  const a = new BotScheduler({ files, now: () => clock, spawn: fakeSpawn(spawns, "a"), killGroup: () => false, log: (l) => logsA.push(l) });
  const b = new BotScheduler({ files: new ScheduleFiles(env), now: () => clock, spawn: fakeSpawn(spawns, "b"), killGroup: () => false, log: (l) => logsB.push(l) });
  await a.tick();
  await a.idle();
  for (const t of ["09:01:01", "09:02:01", "09:03:01"]) {
    clock = new Date(`2026-12-21T${t}Z`);
    await b.tick();
  }
  assert.deepEqual(spawns, ["a"], "b runs nothing while a owns the folder");
  const refusals = logsB.filter((l) => /NOT running the schedules/.test(l));
  assert.equal(refusals.length, 1, logsB.join("\n"));
  assert.match(refusals[0], new RegExp(`pid ${process.pid}`));
  assert.match(logsA[0], /running the schedules in .*owner lock .*owner\.lock/);
  a.stop();
  clock = new Date("2026-12-21T09:04:01Z");
  await b.tick();
  await b.idle();
  assert.deepEqual(spawns, ["a", "b"]);
  assert.ok(logsB.some((l) => /^\[schedules\] running the schedules/.test(l)), logsB.join("\n"));
  b.stop();
});

/** A child node process that runs `code` (an async function body) with store.ts and owner.ts
 * imported; answers its stdout lines. */
const children = new Set<ReturnType<typeof spawn>>();
// A test that fails half-way must not leave a child waiting (the runner would wait for it).
after(() => children.forEach((p) => p.kill("SIGKILL")));
const SERVER = join(import.meta.dirname, "..", "server", "schedules");
function child(dir: string, name: string, code: string) {
  const file = join(dir, `${name}.mjs`);
  writeFileSync(
    file,
    `import { ScheduleFiles } from ${JSON.stringify(join(SERVER, "store.ts"))};\n` +
      `import { OwnerLock } from ${JSON.stringify(join(SERVER, "owner.ts"))};\n` +
      `import { existsSync } from "node:fs";\n` +
      `const until = async (p) => { while (!existsSync(p)) await new Promise((r) => setTimeout(r, 2)); };\n` +
      `await (async () => {${code}})();\n`,
  );
  const p = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", file], { stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  const lines: string[] = [];
  const waiters: Array<() => void> = [];
  p.stdout.on("data", (d) => {
    out += d;
    const parts = out.split("\n");
    out = parts.pop()!;
    lines.push(...parts);
    waiters.splice(0).forEach((w) => w());
  });
  const exited = new Promise<number | null>((r) => p.once("exit", (code) => r(code)));
  children.add(p);
  void exited.then(() => children.delete(p));
  const line = async (re: RegExp) => {
    for (;;) {
      const hit = lines.find((l) => re.test(l));
      if (hit) return hit;
      if (p.exitCode !== null) throw new Error(`${name} exited (${p.exitCode}) before printing ${re}: ${lines.join(" | ")}`);
      await Promise.race([new Promise<void>((r) => waiters.push(r)), exited]);
    }
  };
  return { p, lines, exited, line };
}

test("slot claim across processes: eight processes race for the same lastSlot, exactly one wins", async () => {
  const { env, dir } = dataDir();
  const files = new ScheduleFiles(env);
  files.save(job());
  files.saveState("standup", { lastSlot: "2026-12-20T09:00:00.000Z", running: null, history: [] });
  const go = join(dir, "go");
  const racers = Array.from({ length: 8 }, (_, i) =>
    child(
      dir,
      `racer${i}`,
      `const f = new ScheduleFiles(${JSON.stringify(env)});\n` +
        `console.log("ready");\n` +
        `await until(${JSON.stringify(go)});\n` +
        `console.log(f.claimSlot("standup", "2026-12-20T09:00:00.000Z", "x") ? "won" : "lost");`,
    ),
  );
  await Promise.all(racers.map((r) => r.line(/^ready$/)));
  writeFileSync(go, "");
  const results = await Promise.all(racers.map((r) => r.line(/^(won|lost)$/)));
  await Promise.all(racers.map((r) => r.exited));
  assert.equal(results.filter((r) => r === "won").length, 1, results.join(","));
});

test("owner lock across processes: held by a live daemon, taken over once its process is gone", async () => {
  const { env, dir } = dataDir();
  const files = new ScheduleFiles(env);
  const lockPath = join(files.paths.stateDir, "owner.lock");
  const holder = child(
    dir,
    "holder",
    `const l = new OwnerLock(${JSON.stringify(lockPath)}, { paseoHome: "/srv/lab/home-paseo" });\n` +
      `console.log(l.check().owned ? "owned" : "not owned");\n` +
      `await new Promise((r) => process.stdin.on("end", r).resume());`,
  );
  assert.equal(await holder.line(/owned$/), "owned");
  const mine = new OwnerLock(lockPath, { paseoHome: join(dir, "paseo") });
  const busy = mine.check();
  assert.equal(busy.owned, false);
  assert.equal(!busy.owned && busy.holder?.pid, holder.p.pid);
  assert.equal(!busy.owned && busy.holder?.paseoHome, "/srv/lab/home-paseo");
  holder.p.kill("SIGKILL"); // a daemon that died without releasing the lock
  await holder.exited;
  const now = mine.check();
  assert.equal(now.owned, true);
  assert.equal(now.owned && now.tookOver?.pid, holder.p.pid);
  const info = JSON.parse(readFileSync(lockPath, "utf8"));
  assert.equal(info.pid, process.pid);
  assert.equal(info.paseoHome, join(dir, "paseo"));
  mine.release();
  assert.equal(existsSync(lockPath), false);
});

test("owner lock: a reused pid (same number, other process) is not taken for the owner", () => {
  const { env } = dataDir();
  const files = new ScheduleFiles(env);
  const lockPath = join(files.paths.stateDir, "owner.lock");
  mkdirSync(files.paths.stateDir, { recursive: true });
  const first = new OwnerLock(lockPath);
  // This very pid, but written by a process that started at another time.
  writeFileSync(lockPath, JSON.stringify({ ...first.me, token: "someone-else", procStart: first.me.procStart ? "1" : null }));
  const check = new OwnerLock(lockPath).check();
  if (first.me.procStart) assert.equal(check.owned, true, "Linux: start time differs → stale");
  else assert.equal(check.owned, false, "no /proc: a live pid is taken for the owner");
  // An unreadable lock is stale too.
  writeFileSync(lockPath, "{not json");
  assert.equal(new OwnerLock(lockPath).check().owned, true);
});

test("a stale slot claim (its maker died before writing lastSlot) is taken over, a fresh one is not", async () => {
  const { env } = dataDir();
  const files = new ScheduleFiles(env);
  files.save(job());
  assert.equal(files.claimSlot("standup", null, "c1"), true);
  // The maker died here: lastSlot was never written. A fresh claim still blocks…
  assert.equal(files.claimSlot("standup", null, "c1"), false);
  // …an old one does not.
  const { utimesSync, readdirSync } = await import("node:fs");
  const claims = join(files.paths.stateDir, ".claims");
  const old = (Date.now() - 10 * 60_000) / 1000;
  for (const f of readdirSync(claims)) utimesSync(join(claims, f), old, old);
  assert.equal(files.claimSlot("standup", null, "c1"), true);
  // Once lastSlot has moved on, an old claim for the earlier value never wins again.
  files.saveState("standup", { lastSlot: "2026-12-21T09:00:00.000Z", running: null, history: [] });
  for (const f of readdirSync(claims)) utimesSync(join(claims, f), old, old);
  assert.equal(files.claimSlot("standup", null, "c1"), false);
  // remove() clears the job's claims with its state.
  files.remove("standup");
  assert.deepEqual(readdirSync(claims).filter((f) => f.startsWith("standup@")), []);
});

test("a lab or test daemon (own PASEO_HOME, no DINOBOT_HOME) does not run the real schedules", async () => {
  const home = "/home/someone";
  // The 7 Dec lab daemons: real HOME, lab PASEO_HOME, no DINOBOT_HOME.
  const lab = schedulerRefusal({ HOME: home, PASEO_HOME: "/home/someone/scratch/x/lab/home-paseo" });
  assert.match(lab ?? "", /DINOBOT_HOME is not set and PASEO_HOME \(\/home\/someone\/scratch\/x\/lab\/home-paseo\) is not \/home\/someone\/\.dinobot\/paseo/);
  assert.match(lab ?? "", /\/home\/someone\/\.dinobot\/data\/schedules/);
  // The iOS simulator layer's daemon drops every DINOBOT_ variable; a bare `paseo daemon` (~/.paseo).
  assert.ok(schedulerRefusal({ HOME: home, PASEO_HOME: "/tmp/run/daemon-home" }));
  assert.ok(schedulerRefusal({ HOME: home }));
  // The installed service (daemon.env sets both), a daemon given its own DINOBOT_HOME, or the
  // data dir's own daemon home: allowed.
  assert.equal(schedulerRefusal({ HOME: home, DINOBOT_HOME: "/home/someone/.dinobot", PASEO_HOME: "/home/someone/.dinobot/paseo" }), null);
  assert.equal(schedulerRefusal({ HOME: home, DINOBOT_HOME: "/srv/lab/dinobot", PASEO_HOME: "/srv/lab/home-paseo" }), null);
  assert.equal(schedulerRefusal({ HOME: home, PASEO_HOME: "/home/someone/.dinobot/paseo/" }), null);
});
