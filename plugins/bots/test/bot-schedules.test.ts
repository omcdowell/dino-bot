// In-service bot scheduler (server/schedules): calendar, catch-up, overlap, time limit, one report
// per failed run, adoption after a daemon restart, systemd migration and undo, macOS path.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { nextFire, parseCalendar, parseSpan } from "../server/schedules/calendar";
import { BotScheduler, Cadence, type Spawned } from "../server/schedules/scheduler";
import { ScheduleFiles, type Job } from "../server/schedules/store";
import { migrate, parseEnvironment, parseExecStart, undoMigration, type Systemctl } from "../server/schedules/migrate";
import { scheduleRows, setPaused, withScheduleRows } from "../server/schedules/rows";
import { main as cli } from "../server/schedules/cli";

const ROOT = join(process.cwd(), ".test-tmp-bot-schedules");
rmSync(ROOT, { recursive: true, force: true });
after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;
function home(): { env: NodeJS.ProcessEnv; files: ScheduleFiles; dir: string } {
  const dir = join(ROOT, `h${++n}`);
  mkdirSync(dir, { recursive: true });
  const env = { HOME: dir, DINOBOT_HOME: join(dir, ".dinobot") };
  return { env, files: new ScheduleFiles(env), dir };
}

const at = (iso: string) => new Date(iso);
const job = (over: Partial<Job> = {}): Job => ({
  name: "standup",
  calendar: ["*-*-* 06:00:00 Asia/Singapore"],
  command: ["/bin/true"],
  createdAt: "2026-12-04T12:00:00.000Z",
  ...over,
});

// ---- calendar ----

test("calendar: daily in a zone, weekdays, steps, half-hour zones, shorthands", () => {
  const next = (spec: string, after: string) => nextFire(parseCalendar(spec), at(after))?.toISOString();
  assert.equal(next("*-*-* 06:00:00 Asia/Singapore", "2026-12-04T12:00:00Z"), "2026-12-04T22:00:00.000Z");
  // Friday 23:00 UTC → next weekday 09:00 UTC is Monday.
  assert.equal(next("Mon..Fri *-*-* 09:00:00 UTC", "2026-12-04T23:00:00Z"), "2026-12-07T09:00:00.000Z");
  assert.equal(next("*-*-* *:00/10:00 UTC", "2026-12-04T12:01:00Z"), "2026-12-04T12:10:00.000Z");
  assert.equal(next("*-*-* 10,22:00:00 Asia/Singapore", "2026-12-04T03:00:00Z"), "2026-12-04T14:00:00.000Z");
  // UTC+05:30: 09:00 local = 03:30 UTC (the hour skip must use local minutes).
  assert.equal(next("*-*-* 09:00:00 Asia/Kolkata", "2026-12-04T02:00:00Z"), "2026-12-04T03:30:00.000Z");
  assert.equal(next("weekly", "2026-12-04T00:00:00Z"), next("Mon *-*-* 00:00:00", "2026-12-04T00:00:00Z"));
  assert.equal(next("*-*-* 06:00:30 UTC", "2026-12-04T06:00:30Z"), "2026-12-05T06:00:30.000Z");
  // A one-off in the past never fires again.
  assert.equal(next("2026-11-16 23:25:00 UTC", "2026-12-01T00:00:00Z"), undefined);
  // London spring forward (29 Mar 2026): 01:30 does not exist that day; systemd skips it too.
  assert.equal(next("*-*-* 01:30:00 Europe/London", "2026-03-28T12:00:00Z"), "2026-03-30T00:30:00.000Z");
});

test("calendar: rejects specs outside the subset, spans parse", () => {
  assert.throws(() => parseCalendar("*-*-* 06:00:*"), /seconds/);
  assert.throws(() => parseCalendar("*-*-* 25:00"), /hour/);
  assert.throws(() => parseCalendar("*-*-* 06:00 Mars/Base"), /time zone/);
  assert.equal(parseSpan("15min"), 900);
  assert.equal(parseSpan("1min 30s"), 90);
  assert.equal(parseSpan("1h"), 3600);
  assert.throws(() => parseSpan("soon"));
});

// ---- scheduler with a fake clock and fake processes ----

function harness(over: Partial<Job> = {}, opts: { exit?: number; hang?: boolean } = {}) {
  const h = home();
  h.files.save(job(over));
  let clock = at("2026-12-04T21:59:00Z");
  const spawns: string[] = [];
  const dms: Array<{ to: string; from: string; text: string }> = [];
  const finishers: Array<() => void> = [];
  const alive = new Set<number>();
  let pid = 1000;
  const make = () =>
    new BotScheduler({
      files: h.files,
      now: () => clock,
      spawn: (): Spawned => {
        const p = ++pid;
        alive.add(p);
        spawns.push(clock.toISOString());
        let finish!: (r: { code: number | null; signal: string | null }) => void;
        const exited = new Promise<{ code: number | null; signal: string | null }>((r) => (finish = r));
        const done = () => {
          alive.delete(p);
          finish({ code: opts.exit ?? 0, signal: null });
        };
        if (opts.hang) finishers.push(done);
        else queueMicrotask(done);
        return { pid: p, exited };
      },
      killGroup: (g, signal) => {
        if (!alive.has(g)) return false;
        if (signal) finishers.splice(0).forEach((f) => f());
        return true;
      },
      notify: async (dm) => {
        dms.push(dm);
        return true;
      },
      fallbackNotify: "coordinator",
    });
  return {
    ...h,
    spawns,
    dms,
    make,
    set: (iso: string) => (clock = at(iso)),
    finish: () => finishers.splice(0).forEach((f) => f()),
    alive,
  };
}

test("fires once at its slot, not again on later ticks or after a restart", async () => {
  const t = harness();
  const s = t.make();
  await s.tick();
  assert.deepEqual(t.spawns, []);
  t.set("2026-12-04T22:00:05Z");
  await s.tick();
  await s.tick();
  await s.idle();
  t.set("2026-12-04T22:00:40Z");
  await s.tick();
  await t.make().tick(); // a restarted daemon
  assert.equal(t.spawns.length, 1);
  assert.equal(t.files.state("standup").history.at(-1)?.status, "ok");
  assert.equal(t.dms.length, 0, "a run that succeeds reports nothing itself");
});

test("catch-up one: three days down → exactly one run, for the latest slot", async () => {
  const t = harness();
  t.set("2026-12-08T03:00:00Z");
  const s = t.make();
  await s.tick();
  await s.idle();
  await s.tick();
  assert.equal(t.spawns.length, 1);
  assert.equal(t.files.state("standup").history.at(-1)?.slot, "2026-12-07T22:00:00.000Z");
});

test("catch-up skip and catchUpWithinSec record the slot as missed and do not run", async () => {
  for (const over of [{ catchUp: "skip" as const }, { catchUpWithinSec: 3600 }]) {
    const t = harness(over);
    t.set("2026-12-05T03:00:00Z");
    const s = t.make();
    await s.tick();
    assert.equal(t.spawns.length, 0);
    assert.equal(t.files.state("standup").history.at(-1)?.status, "missed");
    // The next slot runs normally.
    t.set("2026-12-05T22:00:01Z");
    await s.tick();
    await s.idle();
    assert.equal(t.spawns.length, 1);
  }
});

test("no overlap: a slot while the last run goes on is skipped, nothing queues", async () => {
  const t = harness({ calendar: ["*-*-* *:*:00 UTC"], timeoutSec: 3600 }, { hang: true });
  t.set("2026-12-04T22:00:01Z");
  const s = t.make();
  await s.tick();
  t.set("2026-12-04T22:01:01Z");
  await s.tick();
  t.set("2026-12-04T22:02:01Z");
  await s.tick();
  assert.equal(t.spawns.length, 1);
  const statuses = t.files.state("standup").history.map((r) => r.status);
  assert.deepEqual(statuses, ["skipped-overlap", "skipped-overlap"]);
  t.finish();
  await s.idle();
  t.set("2026-12-04T22:03:01Z");
  await s.tick();
  assert.equal(t.spawns.length, 2);
  t.finish();
  await s.idle();
});

test("a failed run sends exactly one DM, to notify or else the escalation bot", async () => {
  const t = harness({}, { exit: 3 });
  t.set("2026-12-04T22:00:01Z");
  const s = t.make();
  await s.tick();
  await s.idle();
  await s.tick();
  await t.make().tick();
  assert.equal(t.dms.length, 1);
  assert.equal(t.dms[0].to, "coordinator");
  assert.equal(t.dms[0].from, "worker:bot-schedule.standup");
  assert.match(t.dms[0].text, /failed \(exit 3\)/);
  assert.equal(t.files.state("standup").history.at(-1)?.notified, true);
});

test("a run left by an earlier daemon: blocks overlap, keeps its deadline, is reported once when stopped", async () => {
  const t = harness({ calendar: ["*-*-* *:*:00 UTC"], timeoutSec: 120, notify: "owner" }, { hang: true });
  t.set("2026-12-04T22:00:01Z");
  const first = t.make();
  await first.tick();
  first.stop();
  // New daemon, same process group still alive.
  const second = t.make();
  t.set("2026-12-04T22:01:01Z");
  await second.tick();
  assert.equal(t.spawns.length, 1, "no second run while the adopted one is alive");
  t.set("2026-12-04T22:02:02Z");
  await second.tick(); // past the 120 s deadline: stopped and reported
  const statuses = t.files.state("standup").history.map((r) => r.status);
  assert.ok(statuses.includes("timeout"), statuses.join(","));
  assert.equal(t.dms.length, 1);
  assert.equal(t.dms[0].to, "owner");
  assert.match(t.dms[0].text, /stopped/);
});

test("a run whose process vanished while the daemon was down ends 'unknown', reported once", async () => {
  const t = harness({}, { hang: true });
  t.set("2026-12-04T22:00:01Z");
  const first = t.make();
  await first.tick();
  first.stop();
  t.alive.clear();
  const second = t.make();
  await second.tick();
  await second.tick();
  assert.equal(t.files.state("standup").history.at(-1)?.status, "unknown");
  assert.equal(t.dms.length, 1);
});

test("every N: slots anchored at createdAt", () => {
  const c = new Cadence(job({ calendar: undefined, every: "15min", createdAt: "2026-12-04T00:00:00Z" }));
  assert.equal(c.next(at("2026-12-04T00:20:00Z"))?.toISOString(), "2026-12-04T00:30:00.000Z");
  assert.equal(c.latest(at("2026-12-04T00:00:00Z"), at("2026-12-04T01:07:00Z"))?.toISOString(), "2026-12-04T01:00:00.000Z");
});

// ---- the time limit, with real processes (POSIX process groups: Linux and macOS) ----

test("time limit: a hanging run and its children are stopped and reported once", { timeout: 60_000 }, async () => {
  const h = home();
  // The grandchild holds this pipe open; `cat` ends when it has stopped (its pid can outlive it for a moment).
  const pipe = join(h.dir, "grandchild.pipe");
  assert.equal(spawnSync("mkfifo", [pipe]).status, 0);
  const cat = spawn("cat", [pipe], { stdio: "ignore" });
  const stopped = once(cat, "exit");
  h.files.save(
    job({
      calendar: ["*-*-* *:*:00 UTC"],
      command: ["/bin/sh", "-c", `sleep 3000 > ${pipe} & wait`],
      timeoutSec: 1,
      createdAt: new Date(Date.now() - 120_000).toISOString(),
    }),
  );
  const dms: string[] = [];
  const s = new BotScheduler({ files: h.files, notify: async (dm) => (dms.push(dm.text), true), fallbackNotify: "coordinator" });
  await s.tick();
  await s.idle();
  const last = h.files.state("standup").history.at(-1)!;
  assert.equal(last.status, "timeout");
  assert.equal(dms.length, 1);
  assert.match(dms[0], /stopped: it ran past its 1 s time limit/);
  assert.deepEqual(await stopped, [0, null], "the grandchild was stopped too");
});

// ---- migration from systemd timers, and back ----

function fakeSystemctl(home: string) {
  const calls: string[][] = [];
  const run: Systemctl = async (args) => {
    calls.push(args);
    if (args[0] === "--version") return "systemd 255\n";
    if (args[0] === "list-unit-files") {
      return JSON.stringify([
        { unit_file: "standup.timer" },
        { unit_file: "watch.timer" },
        { unit_file: "pre.timer" },
        { unit_file: "vendor.timer" },
        { unit_file: "gc@.timer" },
      ]);
    }
    if (args[0] === "show" && args.some((a) => a.endsWith(".timer"))) {
      return [
        `Id=standup.timer\nDescription=Daily standup\nFragmentPath=${home}/.config/systemd/user/standup.timer\nActiveState=active\nUnitFileState=enabled\nUnit=standup.service\nTimersCalendar={ OnCalendar=*-*-* 06:00:00 Asia/Singapore ; next_elapse=x }\nPersistent=yes\nRandomizedDelayUSec=0`,
        `Id=watch.timer\nFragmentPath=${home}/.config/systemd/user/watch.timer\nActiveState=active\nUnitFileState=enabled\nUnit=watch.service\nTimersMonotonic={ OnUnitActiveUSec=2min ; next_elapse=x }\nTimersMonotonic={ OnBootUSec=3min ; next_elapse=x }\nPersistent=no\nRandomizedDelayUSec=0`,
        `Id=pre.timer\nFragmentPath=${home}/.config/systemd/user/pre.timer\nActiveState=active\nUnitFileState=enabled\nUnit=pre.service\nTimersCalendar={ OnCalendar=daily ; next_elapse=x }`,
        `Id=vendor.timer\nFragmentPath=/usr/lib/systemd/user/vendor.timer\nActiveState=active\nUnit=vendor.service\nTimersCalendar={ OnCalendar=daily ; next_elapse=x }`,
      ].join("\n\n");
    }
    if (args[0] === "show") {
      return [
        `Id=standup.service\nType=oneshot\nUser=\nExecStart={ path=${home}/bin/standup.sh ; argv[]=${home}/bin/standup.sh --quiet ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }\nWorkingDirectory=!${home}\nEnvironment=PATH=/usr/bin:/bin "GREETING=good morning"\nEnvironmentFiles=\nTimeoutStartUSec=infinity`,
        `Id=watch.service\nType=oneshot\nExecStart={ path=/usr/bin/env ; argv[]=/usr/bin/env true ; ignore_errors=no ; start_time=[n/a] }\nTimeoutStartUSec=1min 30s`,
        `Id=pre.service\nType=oneshot\nExecStartPre={ path=/bin/true ; argv[]=/bin/true ; ignore_errors=no ; x }\nExecStart={ path=/bin/true ; argv[]=/bin/true ; ignore_errors=no ; x }`,
        `Id=vendor.service\nType=oneshot`,
      ].join("\n\n");
    }
    return "";
  };
  return { run, calls };
}

test("migrate: your plain timers become schedules, systemd stops them, undo gives them back", async () => {
  const h = home();
  const sc = fakeSystemctl(h.dir);
  const now = at("2026-12-04T12:00:00Z");
  const r = await migrate(h.files, sc.run, { home: h.dir, now, platform: "linux" });
  assert.deepEqual(r.moved, ["standup.timer", "watch.timer"]);
  assert.deepEqual(
    r.skipped.map((s) => `${s.timer}: ${s.why}`),
    ["pre.timer: service uses ExecStartPre=", "vendor.timer: unit file outside your home: not a bot timer"],
  );
  const standup = h.files.get("standup")!;
  assert.deepEqual(standup.command, [`${h.dir}/bin/standup.sh`, "--quiet"]);
  assert.deepEqual(standup.calendar, ["*-*-* 06:00:00 Asia/Singapore"]);
  assert.equal(standup.cwd, h.dir);
  assert.deepEqual(standup.env, { PATH: "/usr/bin:/bin", GREETING: "good morning" });
  assert.equal(standup.catchUp, "one");
  assert.equal(standup.timeoutSec, 1800, "no systemd limit → the default hard limit");
  assert.equal(standup.paused, false);
  const watch = h.files.get("watch")!;
  assert.equal(watch.every, "120s");
  assert.equal(watch.timeoutSec, 90);
  assert.equal(watch.catchUp, "skip");
  const writes = sc.calls.filter((c) => c[0] === "disable" || c[0] === "enable");
  assert.deepEqual(writes, [["disable", "--now", "--", "standup.timer"], ["disable", "--now", "--", "watch.timer"]]);

  // Twice is a no-op (names taken), never a second disable.
  const again = await migrate(h.files, sc.run, { home: h.dir, now, platform: "linux" });
  assert.deepEqual(again.moved, []);

  const undo = await undoMigration(h.files, sc.run);
  assert.deepEqual(undo.moved, ["standup.timer", "watch.timer"]);
  assert.equal(h.files.list().jobs.length, 0);
  assert.deepEqual(
    sc.calls.filter((c) => c[0] === "enable"),
    [["enable", "--now", "--", "standup.timer"], ["enable", "--now", "--", "watch.timer"]],
  );
});

test("migrate: a timer systemd will not stop stays on systemd with no schedule written", async () => {
  const h = home();
  const sc = fakeSystemctl(h.dir);
  const run: Systemctl = async (args) => {
    if (args[0] === "disable") throw new Error("Access denied");
    return sc.run(args);
  };
  const r = await migrate(h.files, run, { home: h.dir, only: ["standup"], platform: "linux" });
  assert.deepEqual(r.moved, []);
  assert.match(r.errors[0], /could not stop the timer/);
  assert.equal(h.files.list().jobs.length, 0);
});

test("macOS (no systemd): nothing to migrate, no systemctl call; schedules still run", async () => {
  const h = home();
  const calls: string[][] = [];
  const r = await migrate(h.files, async (a) => (calls.push(a), ""), { platform: "darwin" });
  assert.match(r.errors[0], /systemd is not available/);
  assert.equal(calls.length, 0);
  // The scheduler itself has no platform branch: same run as on Linux.
  const t = harness();
  t.set("2026-12-04T22:00:01Z");
  const s = t.make();
  await s.tick();
  await s.idle();
  assert.equal(t.spawns.length, 1);
});

test("exec and environment parsing refuses what it cannot split safely", () => {
  assert.equal(parseExecStart(`{ path=/bin/sh ; argv[]=/bin/sh -c "echo hi" ; ignore_errors=no ; x }`), null);
  assert.deepEqual(parseExecStart(`{ path=/x ; argv[]=/x a b ; ignore_errors=no ; x }`), ["/x", "a", "b"]);
  assert.deepEqual(parseEnvironment(`A=1 "B=c d"`), { A: "1", B: "c d" });
});

// ---- Schedules screen rows and the CLI ----

test("rows: in-service schedules appear as source dinobot; pause by unit name", () => {
  const h = home();
  h.files.save(job());
  const now = at("2026-12-04T12:00:00Z");
  const [row] = scheduleRows(h.files, now);
  assert.equal(row.unit, "standup.timer");
  assert.equal(row.source, "dinobot");
  assert.equal(row.schedule, "daily 06:00 Asia/Singapore");
  assert.equal(row.nextRunAt, "2026-12-04T22:00:00.000Z");
  const merged = withScheduleRows({ timers: [{ ...row, unit: "other.timer", name: "other", nextRunAt: null, source: undefined }], error: null }, h.files, now);
  assert.deepEqual(merged.timers.map((t) => t.name), ["standup", "other"]);
  assert.equal(setPaused(h.files, "standup.timer", true), true);
  assert.equal(scheduleRows(h.files, now)[0].timerState, "paused");
  assert.equal(setPaused(h.files, "nope.timer", true), false);
});

test("cli: list, pause, migrate --dry-run writes nothing", async () => {
  const h = home();
  h.files.save(job());
  const out: string[] = [];
  assert.equal(await cli(["list"], h.env, async () => "", (l) => out.push(l)), 0);
  assert.match(out[0], /^standup {2}active {2}\*-\*-\* 06:00:00 Asia\/Singapore {2}next /);
  assert.equal(await cli(["pause", "standup"], h.env, async () => "", (l) => out.push(l)), 0);
  assert.equal(h.files.get("standup")?.paused, true);
  const sc = fakeSystemctl(h.dir);
  out.length = 0;
  if (process.platform === "linux") {
    assert.equal(await cli(["migrate", "--dry-run", "--only", "watch"], { ...h.env }, sc.run, (l) => out.push(l)), 0);
    assert.equal(h.files.get("watch"), null);
    assert.match(out.join("\n"), /would move: watch.timer → watch \(every 120s; limit 90 s; catch-up skip\)/);
    assert.ok(!sc.calls.some((c) => c[0] === "disable"));
  }
});
