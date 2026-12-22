// The in-service bot scheduler (L11): runs bot schedules inside the daemon instead of systemd
// user timers, so they behave the same on Linux, macOS and a VPS. Rules:
//
// - Slots. A job fires at each calendar slot (or every N). `lastSlot` (persisted before the run
//   starts) is the last slot decided; the next one is after it, so a crash or restart never fires
//   the same slot twice.
// - Catch-up. A slot found more than GRACE_MS late (daemon down, laptop asleep) is "missed".
//   catchUp "one" (default, as systemd Persistent=true): run once for the latest missed slot,
//   never once per missed slot; `catchUpWithinSec` caps how old that slot may be. "skip": record
//   it as missed and wait for the next slot.
// - No overlap. While a run of a job is going, its slots are recorded as skipped-overlap; nothing
//   queues. A run left by an earlier daemon (state.running with a live process group) still counts.
// - Time limit. Each run gets timeoutSec (default 30 min); then SIGTERM to its process group, and
//   SIGKILL 10 s later. A run left by an earlier daemon keeps its deadline.
// - One owner (SO2). Only the daemon holding `.state/owner.lock` runs this folder's schedules;
//   another one waits, says so once, and takes over when the owner's process is gone. Each slot is
//   claimed with an atomic compare-and-set of lastSlot (ScheduleFiles.claimSlot), so two schedulers
//   on one folder can never both fire a slot. See owner.ts.
// - Reporting. A run that fails, times out or ends unknown sends one DM to the job's `notify` bot
//   (else the host's escalation bot) from worker:bot-schedule.<name> (worker:schedule.* belongs to agent schedules); `notified` in the history makes
//   it at most one per run. A run that succeeds sends nothing: the job does its own reporting.
//
// Pure scheduling logic with injected clock, spawn and kill, so the tests drive it with a fake
// clock (and real processes for the time-limit test).
import { spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { nextFire, parseCalendar, parseSpan, type Calendar } from "./calendar.ts";
import { OwnerLock, type OwnerInfo } from "./owner.ts";
import { DEFAULT_TIMEOUT_SEC, ScheduleFiles, type Job, type JobState, type RunRecord, type RunStatus } from "./store.ts";

export const GRACE_MS = 2 * 60_000;
export const KILL_AFTER_MS = 10_000;
/** The longest the scheduler sleeps between checks (picks up edits and clock jumps). */
export const MAX_SLEEP_MS = 30_000;

export type Notify = (dm: { to: string; from: string; text: string }) => Promise<boolean>;

export interface Spawned {
  pid: number;
  /** Resolves when the process exits. */
  exited: Promise<{ code: number | null; signal: string | null }>;
}

export interface SchedulerDeps {
  files: ScheduleFiles;
  now?: () => Date;
  spawn?: (job: Job, logPath: string) => Spawned;
  /** Signal a whole process group (negative pid); false when it is gone. */
  killGroup?: (pgid: number, signal: NodeJS.Signals | 0) => boolean;
  notify?: Notify;
  /** Escalation bot used when a job has no `notify`. */
  fallbackNotify?: string | null;
  log?: (line: string) => void;
  /** The single-owner lock (default `.state/owner.lock` with this process's PASEO_HOME); null =
   * no owner lock (tests of the slot claim alone). */
  owner?: OwnerLock | null;
}

export function realSpawn(job: Job, logPath: string): Spawned {
  const fd = openSync(logPath, "a", 0o600);
  writeSync(fd, `\n== ${new Date().toISOString()} ${job.command.join(" ")}\n`);
  const env = { ...process.env, ...(job.env ?? {}) };
  // A job is not a Paseo agent: bot-dm --from worker:… must be allowed.
  delete env.PASEO_AGENT_ID;
  const child = nodeSpawn(job.command[0], job.command.slice(1), {
    cwd: job.cwd ?? undefined,
    env,
    // Its own process group, so the time limit stops grandchildren too (POSIX: Linux and macOS).
    detached: true,
    stdio: ["ignore", fd, fd],
  });
  closeSync(fd);
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once("error", (error) => resolve({ code: null, signal: `spawn failed: ${error.message}` }));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  child.unref();
  return { pid: child.pid ?? -1, exited };
}

export function realKillGroup(pgid: number, signal: NodeJS.Signals | 0): boolean {
  if (pgid <= 1) return false;
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    return false;
  }
}

/** Slot instants of a job. */
export class Cadence {
  private readonly cals: Calendar[];
  private readonly everyMs: number | null;
  private readonly job: Job;
  constructor(job: Job) {
    this.job = job;
    this.cals = (job.calendar ?? []).map((spec) => parseCalendar(spec));
    this.everyMs = job.every ? parseSpan(job.every) * 1000 : null;
  }
  /** The first slot strictly after `after`, or null (only one-offs that have passed). */
  next(after: Date): Date | null {
    if (this.everyMs) {
      const anchor = Date.parse(this.job.createdAt);
      const n = Math.floor((after.getTime() - anchor) / this.everyMs) + 1;
      return new Date(anchor + Math.max(n, 1) * this.everyMs);
    }
    let best: Date | null = null;
    for (const cal of this.cals) {
      const at = nextFire(cal, after);
      if (at && (!best || at < best)) best = at;
    }
    return best;
  }
  /** The latest slot in (after, until], or null. */
  latest(after: Date, until: Date): Date | null {
    let found: Date | null = null;
    let cursor = after;
    // Bounded: a minutely job after a month away walks at most this many steps, then jumps.
    for (let i = 0; i < 2000; i++) {
      const at = this.next(cursor);
      if (!at || at > until) return found;
      found = at;
      cursor = at;
    }
    // Jump to a day before `until` (at most 1440 minutely slots) and walk from there, once.
    const dayBefore = new Date(until.getTime() - 86_400_000);
    if (dayBefore <= cursor) return found;
    return this.latest(dayBefore, until) ?? found;
  }
}

/** Stable 0..max seconds for a slot (RandomizedDelaySec), so a restart keeps the same instant. */
export function jitterMs(job: Job, slot: Date): number {
  if (!job.randomDelaySec) return 0;
  const h = createHash("sha256").update(`${job.name}@${slot.toISOString()}`).digest().readUInt32BE(0);
  return (h % (job.randomDelaySec * 1000 + 1));
}

const describeStatus = (r: RunRecord) =>
  r.status === "timeout"
    ? `stopped: it ran past its ${r.detail ?? "time limit"}`
    : r.status === "unknown"
      ? `ended while the daemon was down (${r.detail ?? "exit status unknown"})`
      : `failed (${r.signal ? `signal ${r.signal}` : `exit ${r.exitCode}`})`;

export class BotScheduler {
  private readonly files: ScheduleFiles;
  private readonly now: () => Date;
  private readonly spawn: (job: Job, logPath: string) => Spawned;
  private readonly killGroup: (pgid: number, signal: NodeJS.Signals | 0) => boolean;
  private readonly notify: Notify | null;
  private readonly fallbackNotify: string | null;
  private readonly log: (line: string) => void;
  /** Runs this process started: name → exit promise. */
  private readonly live = new Map<string, Promise<void>>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private ticking: Promise<number> | null = null;
  private stopped = true;
  private readonly owner: OwnerLock | null;
  /** What the last owner check said, so a change is logged once (not every tick). */
  private ownerSaid: string | null = null;

  constructor(deps: SchedulerDeps) {
    this.files = deps.files;
    this.now = deps.now ?? (() => new Date());
    this.spawn = deps.spawn ?? realSpawn;
    this.killGroup = deps.killGroup ?? realKillGroup;
    this.notify = deps.notify ?? null;
    this.fallbackNotify = deps.fallbackNotify ?? null;
    this.log = deps.log ?? (() => {});
    this.owner =
      deps.owner === undefined ? new OwnerLock(join(this.files.paths.stateDir, "owner.lock"), { paseoHome: process.env.PASEO_HOME ?? null }) : deps.owner;
  }

  /** True while this scheduler owns the folder; logs each change of owner once. */
  private owns(): boolean {
    if (!this.owner) return true;
    let said: string;
    let owned: boolean;
    try {
      const check = this.owner.check();
      owned = check.owned;
      said = check.owned
        ? `[schedules] running the schedules in ${this.files.paths.dir} (owner lock ${this.owner.path}${check.tookOver ? `, taken over from ${describeOwner(check.tookOver)}, which is gone` : ""})`
        : `[schedules] NOT running the schedules in ${this.files.paths.dir}: ${check.holder ? describeOwner(check.holder) : "another daemon"} owns them (${this.owner.path}); this daemon (${describeOwner(this.owner.me)}) takes over if it stops`;
    } catch (error) {
      owned = false;
      said = `[schedules] NOT running the schedules in ${this.files.paths.dir}: owner lock ${this.owner.path}: ${error instanceof Error ? error.message : String(error)}`;
    }
    const key = owned ? "owned" : said;
    if (key !== this.ownerSaid) {
      this.ownerSaid = key;
      this.log(said);
    }
    return owned;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.loop();
  }

  /** Stops the loop. Running jobs keep going (their own process groups); the next daemon adopts them. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    try {
      this.owner?.release();
    } catch {}
    this.ownerSaid = null;
  }

  /** Wakes the loop now (after an edit through the app or CLI). */
  poke(): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.loop();
  }

  private loop(): void {
    void this.tick()
      .catch((error) => {
        this.log(`[schedules] tick failed: ${error instanceof Error ? error.message : String(error)}`);
        return MAX_SLEEP_MS;
      })
      .then((sleep) => {
        if (this.stopped || this.timer) return;
        this.timer = setTimeout(() => {
          this.timer = null;
          this.loop();
        }, sleep);
        (this.timer as { unref?: () => void }).unref?.();
      });
  }

  /** Waits for every run this process started (tests). */
  async idle(): Promise<void> {
    while (this.live.size) await Promise.all([...this.live.values()]);
  }

  /** One pass over every job; answers how long to sleep before the next. Serialised. */
  tick(): Promise<number> {
    const run = (this.ticking ?? Promise.resolve(0)).then(() => this.tickOnce());
    this.ticking = run.catch(() => 0);
    return run;
  }

  private async tickOnce(): Promise<number> {
    if (!this.owns()) return MAX_SLEEP_MS;
    const now = this.now();
    const { jobs, errors } = this.files.list();
    for (const error of errors) this.log(`[schedules] skipped: ${error}`);
    let sleep = MAX_SLEEP_MS;
    for (const job of jobs) {
      const wake = await this.tickJob(job, now);
      if (wake !== null) sleep = Math.min(sleep, Math.max(wake.getTime() - now.getTime(), 250));
    }
    return sleep;
  }

  /** Answers when this job next needs attention (null = nothing scheduled). */
  private async tickJob(job: Job, now: Date): Promise<Date | null> {
    const state = this.files.state(job.name);
    let deadline: Date | null = null;
    if (state.running && !this.live.has(job.name)) {
      // Left by an earlier daemon: adopt it (overlap guard, time limit), or close it if gone.
      if (this.killGroup(state.running.pgid, 0)) {
        deadline = new Date(state.running.deadline);
        if (now >= deadline) await this.stopForTimeout(job, state, now);
      } else {
        const ended: RunRecord = { ...stripRunning(state.running), endedAt: now.toISOString(), status: "unknown", detail: "the daemon restarted while it ran" };
        state.running = null;
        state.history.push(ended);
        this.files.saveState(job.name, state);
        await this.report(job, ended);
      }
    } else if (state.running) {
      deadline = new Date(state.running.deadline);
    }
    if (job.paused) return deadline;

    const cadence = new Cadence(job);
    const anchor = new Date(state.lastSlot ?? job.createdAt);
    const first = cadence.next(anchor);
    if (!first) return deadline;
    if (first.getTime() + jitterMs(job, first) > now.getTime()) return min(deadline, new Date(first.getTime() + jitterMs(job, first)));

    // One or more slots are due. Only the latest matters (no burst of catch-up runs).
    const latest = cadence.latest(anchor, now) ?? first;
    const due = latest.getTime() + jitterMs(job, latest);
    if (due > now.getTime()) {
      // Only the jitter is pending; older slots in between are dropped silently like systemd.
      return min(deadline, new Date(due));
    }
    const late = now.getTime() - due > GRACE_MS;
    const slot = latest.toISOString();
    // Atomic compare-and-set of lastSlot: only one scheduler moves it on from what it read.
    if (!this.files.claimSlot(job.name, state.lastSlot, job.createdAt)) {
      this.log(`[schedules] ${job.name}: slot ${slot} already claimed by another scheduler; not fired here`);
      return min(deadline, cadence.next(latest));
    }
    const record = (status: RunRecord["status"], detail: string | null) => {
      state.lastSlot = slot;
      state.history.push({ slot, startedAt: now.toISOString(), endedAt: now.toISOString(), status, detail });
      this.files.saveState(job.name, state);
    };
    if (state.running) {
      record("skipped-overlap", `the run for ${state.running.slot} was still going`);
    } else if (late && (job.catchUp === "skip" || (job.catchUpWithinSec != null && now.getTime() - due > job.catchUpWithinSec * 1000))) {
      record("missed", "the daemon was not running at that time");
    } else {
      this.startRun(job, state, latest, now);
      deadline = state.running ? new Date((state.running as { deadline: string }).deadline) : deadline;
    }
    return min(deadline, cadence.next(latest));
  }

  private startRun(job: Job, state: JobState, slot: Date, now: Date): void {
    const timeoutMs = (job.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000;
    const deadline = new Date(now.getTime() + timeoutMs);
    // Persist the slot first: whatever happens next, this slot never fires again.
    state.lastSlot = slot.toISOString();
    this.files.saveState(job.name, state);
    let spawned: Spawned;
    try {
      spawned = this.spawn(job, this.files.logPath(job.name));
    } catch (error) {
      spawned = { pid: -1, exited: Promise.resolve({ code: null, signal: `spawn failed: ${error instanceof Error ? error.message : String(error)}` }) };
    }
    state.running = {
      slot: slot.toISOString(),
      startedAt: now.toISOString(),
      endedAt: null,
      status: "running",
      pid: spawned.pid,
      pgid: spawned.pid,
      deadline: deadline.toISOString(),
    };
    this.files.saveState(job.name, state);
    this.log(`[schedules] ${job.name}: started (slot ${slot.toISOString()}, pid ${spawned.pid})`);

    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const limit = setTimeout(() => {
      timedOut = true;
      this.killGroup(spawned.pid, "SIGTERM");
      killTimer = setTimeout(() => this.killGroup(spawned.pid, "SIGKILL"), KILL_AFTER_MS);
      (killTimer as { unref?: () => void }).unref?.();
    }, timeoutMs);
    (limit as { unref?: () => void }).unref?.();

    const done = spawned.exited.then(async ({ code, signal }) => {
      clearTimeout(limit);
      if (killTimer) clearTimeout(killTimer);
      // Leftover grandchildren of a finished run would overlap the next one.
      if (timedOut) this.killGroup(spawned.pid, "SIGKILL");
      const latest = this.files.state(job.name);
      const status: RunStatus = timedOut ? "timeout" : code === 0 ? "ok" : "failed";
      const ended: RunRecord = {
        slot: slot.toISOString(),
        startedAt: now.toISOString(),
        endedAt: this.now().toISOString(),
        status,
        exitCode: code,
        signal,
        detail: timedOut ? `${span(timeoutMs)} time limit` : signal?.startsWith("spawn failed") ? signal : null,
      };
      latest.running = null;
      latest.history.push(ended);
      this.files.saveState(job.name, latest);
      this.log(`[schedules] ${job.name}: ${status}${code !== null ? ` (exit ${code})` : signal ? ` (${signal})` : ""}`);
      await this.report(job, ended);
    });
    this.live.set(job.name, done.finally(() => this.live.delete(job.name)));
  }

  private async stopForTimeout(job: Job, state: JobState, now: Date): Promise<void> {
    const running = state.running!;
    this.killGroup(running.pgid, "SIGTERM");
    // Not our child: give it the same 10 s, then make sure.
    setTimeout(() => this.killGroup(running.pgid, "SIGKILL"), KILL_AFTER_MS).unref?.();
    const ended: RunRecord = { ...stripRunning(running), endedAt: now.toISOString(), status: "timeout", detail: "time limit (run adopted after a daemon restart)" };
    state.running = null;
    state.history.push(ended);
    this.files.saveState(job.name, state);
    await this.report(job, ended);
  }

  /** At most one DM per run that did not succeed. */
  private async report(job: Job, run: RunRecord): Promise<void> {
    if (run.status === "ok" || !this.notify) return;
    const to = job.notify ?? this.fallbackNotify;
    if (!to) return;
    const state = this.files.state(job.name);
    const entry = state.history.find((r) => r.slot === run.slot && r.startedAt === run.startedAt);
    if (entry?.notified) return;
    const text = `Schedule ${job.name}: the run for ${run.slot} ${describeStatus(run)}. Output: ${this.files.logPath(job.name)}`;
    const sent = await this.notify({ to, from: `worker:bot-schedule.${job.name}`, text }).catch(() => false);
    if (sent && entry) {
      entry.notified = true;
      this.files.saveState(job.name, state);
    }
  }
}

const describeOwner = (o: OwnerInfo) => `pid ${o.pid}${o.paseoHome ? `, PASEO_HOME ${o.paseoHome}` : ""}, since ${o.since}`;

function stripRunning(r: NonNullable<JobState["running"]>): RunRecord {
  const { pid: _pid, pgid: _pgid, deadline: _deadline, ...rest } = r;
  return rest;
}

const span = (ms: number) => (ms % 60_000 === 0 ? `${ms / 60_000} min` : `${Math.round(ms / 1000)} s`);

function min(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return a < b ? a : b;
}
