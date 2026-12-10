// Rate-limit auto-resume (server/limits.ts, server/limits-host.ts): key parsing, backoff, probe-then-stagger,
// once per reset, restart survival, the rollback flag, and how bots and workers are resumed.
import { strict as assert } from "node:assert";
import { after, describe, it } from "node:test";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { BACKOFF_MAX_MS, HOUR_MS, Limits, PROBE_MS, STAGGER_MS, backoffMs, isRateLimit, limitKey, limitsPath } from "../server/limits";
import { createLimitsHost, refreshLaunch, resetFromReport, RESUME_SENDER, WORKER_PROMPT } from "../server/limits-host";
import { appendRegistry, appendJsonl, readRegistry, WorkersService, type HerdrAgent, type LaunchRecord } from "../server/workers";
import { pausedLabel } from "../shared/paused";

const TMP = ".test-tmp-limits";
after(() => rmSync(TMP, { recursive: true, force: true }));
let fresh = 0;
const dir = () => {
  const d = join(TMP, `${process.pid}-${++fresh}`);
  mkdirSync(d, { recursive: true });
  return d;
};
const T0 = Date.parse("2026-12-07T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

const PROXY_429 = `429 {"type":"error","error":{"type":"rate_limit_error","message":"Consumer \\"alice\\" quota exceeded (seven_day)"}}`;

describe("keys", () => {
  it("a proxy's consumer 429 is keyed by its consumer and window, escaped or not", () => {
    assert.equal(limitKey(PROXY_429, { engine: "pi" }), "proxy:alice:seven_day");
    assert.equal(limitKey('API Error: 429 Consumer "bob" quota exceeded (five_hour)', { engine: "claude-code" }), "proxy:bob:five_hour");
    assert.equal(limitKey('429 Consumer "bob" exceeded quota (seven_day)', { engine: "pi" }), "proxy:bob:seven_day");
  });
  it("anything else is the engine's account", () => {
    assert.equal(limitKey("429 Too Many Requests", { engine: "pi" }), "pi:default");
    assert.equal(limitKey("You've hit your limit · resets 5pm", { engine: "claude-code" }), "claude-code:default");
    assert.equal(limitKey("RESOURCE_EXHAUSTED", { engine: "agy", account: "work" }), "agy:work");
  });
  it("rate limits are told from other failures", () => {
    for (const m of [PROXY_429, "rate_limit_error", "Claude AI usage limit reached", "Too Many Requests", "RESOURCE_EXHAUSTED", "You've hit your limit"]) assert.ok(isRateLimit(m), m);
    for (const m of ["Connection error.", "529 overloaded", "socket hang up", "", null]) assert.ok(!isRateLimit(m), String(m));
  });
});

describe("backoff", () => {
  it("1 h, doubling, at most 6 h", () => {
    assert.deepEqual([0, 1, 2, 3, 4, 9].map(backoffMs), [HOUR_MS, 2 * HOUR_MS, 4 * HOUR_MS, 6 * HOUR_MS, 6 * HOUR_MS, BACKOFF_MAX_MS]);
  });
});

/** Limits on a clock the test moves, recording resumes. */
function rig(opts: { path?: string; reset?: string | null; resumable?: (a: string) => boolean } = {}) {
  const clock = { now: T0 };
  const resumed: Array<{ agent: string; at: number }> = [];
  const path = opts.path ?? join(dir(), "limits.json");
  const make = () =>
    new Limits({
      path,
      now: () => clock.now,
      resume: async (agent) => {
        if (opts.resumable && !opts.resumable(agent)) return false;
        resumed.push({ agent, at: clock.now });
        return true;
      },
      resetOf: async () => opts.reset ?? null,
    });
  return { clock, resumed, path, make, limits: make() };
}

describe("Limits", () => {
  it("unknown reset: 1 h; the usage source's time when it has one; the engine's retryAt first", async () => {
    const a = rig();
    await a.limits.hit("pi:default", "bot:a");
    assert.deepEqual(a.limits.snapshot().limits["pi:default"], { until: iso(T0 + HOUR_MS), source: "backoff", waiting: ["bot:a"], attempts: 0 });
    const b = rig({ reset: iso(T0 + 3 * HOUR_MS) });
    await b.limits.hit("proxy:alice:seven_day", "bot:a");
    assert.equal(b.limits.snapshot().limits["proxy:alice:seven_day"]!.until, iso(T0 + 3 * HOUR_MS));
    assert.equal(b.limits.snapshot().limits["proxy:alice:seven_day"]!.source, "usage");
    await b.limits.hit("claude-code:default", "bot:c", { retryAt: iso(T0 + 600_000) });
    assert.equal(b.limits.snapshot().limits["claude-code:default"]!.source, "engine");
    assert.equal(b.limits.pausedUntil("bot:c"), iso(T0 + 600_000));
    assert.equal(b.limits.pausedUntil("bot:nobody"), null);
  });

  it("probe first; the rest 30 s apart once it is through; then the entry is gone", async () => {
    const r = rig();
    for (const a of ["bot:a", "worker:w1", "bot:b"]) await r.limits.hit("k", a);
    await r.limits.hit("k", "bot:a"); // again while waiting: once in the list
    assert.deepEqual(r.limits.snapshot().limits.k!.waiting, ["bot:a", "worker:w1", "bot:b"]);
    r.clock.now = T0 + HOUR_MS - 1;
    await r.limits.tick();
    assert.equal(r.resumed.length, 0, "not before until");
    r.clock.now = T0 + HOUR_MS;
    await r.limits.tick();
    await r.limits.tick();
    assert.deepEqual(r.resumed.map((x) => x.agent), ["bot:a"], "one probe");
    r.clock.now += PROBE_MS - 1;
    await r.limits.tick();
    assert.equal(r.resumed.length, 1, "the rest wait for the probe");
    r.clock.now += 1;
    await r.limits.tick();
    assert.deepEqual(r.resumed.map((x) => x.agent), ["bot:a", "worker:w1"]);
    r.clock.now += STAGGER_MS - 1;
    await r.limits.tick();
    assert.equal(r.resumed.length, 2, "30 s apart");
    r.clock.now += 1;
    await r.limits.tick();
    assert.deepEqual(r.resumed.map((x) => x.agent), ["bot:a", "worker:w1", "bot:b"]);
    await r.limits.tick();
    assert.equal(r.limits.snapshot().limits.k, undefined);
    r.clock.now += 10 * HOUR_MS;
    await r.limits.tick();
    assert.equal(r.resumed.length, 3, "once per reset: no loop");
  });

  it("a bot's completed turn ends the probe early", async () => {
    const r = rig();
    await r.limits.hit("k", "bot:a");
    await r.limits.hit("k", "bot:b");
    r.clock.now = T0 + HOUR_MS;
    await r.limits.tick();
    r.limits.ok("bot:a");
    r.clock.now += STAGGER_MS;
    await r.limits.tick();
    assert.deepEqual(r.resumed.map((x) => x.agent), ["bot:a", "bot:b"]);
  });

  it("a probe that hits the limit again pushes until out (doubling) and is the probe next time", async () => {
    const r = rig();
    await r.limits.hit("k", "bot:a");
    await r.limits.hit("k", "bot:b");
    r.clock.now = T0 + HOUR_MS;
    await r.limits.tick();
    r.clock.now += 5_000;
    await r.limits.hit("k", "bot:a");
    const e = r.limits.snapshot().limits.k!;
    assert.equal(e.attempts, 1);
    assert.equal(e.until, iso(r.clock.now + 2 * HOUR_MS));
    assert.deepEqual(e.waiting, ["bot:a", "bot:b"]);
    assert.equal(e.probe, undefined);
    r.clock.now += PROBE_MS;
    await r.limits.tick();
    assert.equal(r.resumed.length, 1, "nothing resumed while limited again");
    r.clock.now = Date.parse(e.until);
    await r.limits.tick();
    assert.deepEqual(r.resumed.map((x) => x.agent), ["bot:a", "bot:a"], "one resume per reset, the same probe");
  });

  it("the same worker error read again is not a new hit", async () => {
    const r = rig();
    const at = iso(T0 - 1000);
    await r.limits.hit("k", "worker:w", { at });
    r.clock.now = T0 + HOUR_MS;
    await r.limits.tick(); // probe
    await r.limits.hit("k", "worker:w", { at }); // the notifier's next check, before the worker's new turn
    assert.equal(r.limits.snapshot().limits.k!.attempts, 0, "stale error: no failure");
    r.clock.now += PROBE_MS;
    await r.limits.tick();
    await r.limits.tick();
    assert.equal(r.limits.snapshot().limits.k, undefined);
    assert.equal(r.resumed.length, 1);
  });

  it("an agent that cannot be resumed (finished, gone) is dropped and the next one probes", async () => {
    const r = rig({ resumable: (a) => a !== "worker:gone" });
    await r.limits.hit("k", "worker:gone");
    await r.limits.hit("k", "bot:b");
    r.clock.now = T0 + HOUR_MS;
    await r.limits.tick();
    await r.limits.tick();
    assert.deepEqual(r.resumed.map((x) => x.agent), ["bot:b"]);
  });

  it("survives a restart: state on disk, a probe sent before it is not sent again", async () => {
    const r = rig();
    await r.limits.hit("k", "bot:a");
    await r.limits.hit("k", "worker:w");
    r.clock.now = T0 + HOUR_MS;
    await r.limits.tick();
    assert.equal(JSON.parse(readFileSync(r.path, "utf8")).limits.k.probe.agent, "bot:a");
    const again = r.make(); // the daemon started again
    assert.equal(again.pausedUntil("worker:w"), iso(T0 + HOUR_MS));
    await again.tick();
    assert.equal(r.resumed.length, 1, "no second probe");
    r.clock.now += PROBE_MS + STAGGER_MS;
    await again.tick();
    assert.deepEqual(r.resumed.map((x) => x.agent), ["bot:a", "worker:w"]);
  });

  it("an unreadable file starts empty", async () => {
    const d = dir();
    const path = join(d, "limits.json");
    appendJsonl(path, { not: "a state" });
    const r = rig({ path });
    assert.deepEqual(r.limits.snapshot(), { v: 1, limits: {}, seen: {} });
  });
});

describe("limits host", () => {
  const launch = (worker: string, extra: Partial<LaunchRecord> = {}): LaunchRecord => ({ v: 1, type: "launch", ts: iso(T0 - 60_000), worker, pane: "w1:p1", bot: "a", id: `${worker}-1`, ...extra });
  const host = (env: NodeJS.ProcessEnv = {}, codes: Record<string, number> = {}) => {
    const d = dir();
    const registryPath = join(d, "launches.jsonl");
    const calls: Array<{ bin: string; args: string[] }> = [];
    const clock = { now: T0 };
    const h = createLimitsHost({
      env: { DINOBOT_HOME: join(d, "home"), ...env },
      botsRoot: join(d, "bots"),
      herdrEnv: () => ({ PASEO_BOTS_HERDR: "herdr-test" }),
      registryPath,
      run: async (bin, args) => {
        calls.push({ bin, args });
        return codes[args[0]!] ?? codes[args[2]!] ?? 0;
      },
      now: () => clock.now,
    });
    return { h, calls, clock, registryPath, d };
  };

  it("DINOBOT_AUTO_RESUME=0 turns it off; the file is $DINOBOT_HOME/state/limits.json", () => {
    assert.equal(host({ DINOBOT_AUTO_RESUME: "0" }).h, null);
    assert.notEqual(host({ DINOBOT_AUTO_RESUME: "1" }).h, null);
    assert.equal(limitsPath({ DINOBOT_HOME: "/x" }), "/x/state/limits.json");
  });

  it("records an engine's rate-limit turn end and a pi bot's 429, not other failures", async () => {
    const { h, d } = host();
    h!.engineTurnEnd("claude-code", "a", { type: "turn.end", turn: "t", reason: "error", error: { kind: "rate-limit", message: "API Error: 429", retryAt: iso(T0 + 60_000) } });
    h!.engineTurnEnd("agy", "b", { type: "turn.end", turn: "t", reason: "error", error: { kind: "engine", message: "Connection error." } });
    h!.piTurnEnd(join(d, "bots", "c"), { kind: "failed", error: { message: PROXY_429 } });
    h!.piTurnEnd(join(d, "elsewhere", "x"), { kind: "failed", error: { message: PROXY_429 } });
    await h!.limits.tick();
    const s = h!.limits.snapshot();
    assert.deepEqual(Object.keys(s.limits).sort(), ["claude-code:default", "proxy:alice:seven_day"]);
    assert.deepEqual(s.limits["claude-code:default"]!.waiting, ["bot:a"]);
    assert.equal(s.limits["claude-code:default"]!.until, iso(T0 + 60_000));
    assert.deepEqual(s.limits["proxy:alice:seven_day"]!.waiting, ["bot:c"]);
    assert.equal(h!.pausedBot("b"), null);
  });

  it("resumes a bot with one system DM (busy counts) and a worker with herdr agent prompt; a finished worker is dropped", async () => {
    const { h, calls, clock, registryPath } = host({}, { busybot: 4 });
    appendRegistry(registryPath, launch("w1"));
    appendRegistry(registryPath, launch("w2"));
    appendJsonl(registryPath, { v: 1, type: "done", ts: iso(T0 - 1000), worker: "w2" });
    assert.equal(await h!.workerStalled(launch("w1"), { message: "429 Too Many Requests", at: iso(T0 - 5000), source: "session" }), iso(T0 + HOUR_MS));
    assert.equal(await h!.workerStalled(launch("w1"), { message: "429 Too Many Requests", at: null, source: "pane" }), null, "a pane line is not taken");
    await h!.workerStalled(launch("w2"), { message: "429 Too Many Requests", at: iso(T0 - 5000), source: "session" });
    h!.engineTurnEnd("claude-code", "busybot", { type: "turn.end", turn: "t", reason: "error", error: { kind: "rate-limit", message: "429" } });
    // The worker is pi, the bot Claude Code: two keys.
    await h!.limits.tick();
    clock.now = T0 + HOUR_MS;
    await h!.limits.tick();
    clock.now += PROBE_MS;
    await h!.limits.tick();
    await h!.limits.tick();
    const herdr = calls.filter((c) => c.bin === "herdr-test");
    assert.deepEqual(herdr.map((c) => c.args), [["agent", "prompt", "w1", WORKER_PROMPT]], "w2 is done: not prompted");
    const dm = calls.find((c) => c.args[0] === "busybot")!;
    assert.deepEqual(dm.args.slice(0, 6), ["busybot", "--from", RESUME_SENDER, "--kind", "resume", "--only-if-idle"]);
    assert.match(dm.args.at(-1)!, /^\[resumed after rate limit\]/);
    assert.deepEqual(h!.limits.snapshot().limits, {}, "all through");
  });

  it("a worker launched 60 h ago and resumed after a 429 shows as running again (its launch is refreshed)", async () => {
    const { h, clock, registryPath, d } = host();
    const old = launch("weekly-w", { ts: iso(T0 - 60 * HOUR_MS), since: iso(T0 - 60 * HOUR_MS - 5000), session: "/s/weekly.jsonl", engine: "pi", sessionId: "sid-1", minutes: 90 });
    appendRegistry(registryPath, old);
    let agents: HerdrAgent[] = [{ name: "weekly-w", pane_id: "w1:p1", agent_status: "idle" }];
    const service = new WorkersService({ registryPath, workersRoot: join(d, "workers"), listHerdr: async () => agents, now: () => clock.now });
    const view = async () => (await service.byBot([{ id: "a", cwd: join(d, "bots", "a"), agentId: null }], () => null)).bots[0]!.workers[0]!;
    assert.deepEqual([(await view()).state, (await view()).reason], ["finished", "expired"], "before: past MAX_AGE_MS");

    await h!.workerStalled(old, { message: PROXY_429, at: iso(T0 - 1000), source: "session" });
    clock.now = T0 + HOUR_MS;
    await h!.limits.tick(); // the probe: herdr agent prompt weekly-w continue
    agents = [{ name: "weekly-w", pane_id: "w1:p1", agent_status: "working" }];
    const v = await view();
    assert.equal(v.state, "running");
    assert.equal(v.since, iso(T0 + HOUR_MS));
    const records = await readRegistry(registryPath);
    assert.equal(records.length, 2);
    assert.deepEqual(refreshLaunch(old, T0 + HOUR_MS), { v: 1, type: "launch", ts: iso(T0 + HOUR_MS), worker: "weekly-w", pane: "w1:p1", bot: "a", id: "weekly-w-1", session: "/s/weekly.jsonl", engine: "pi", sessionId: "sid-1", minutes: 90 });
    assert.equal(records[1]!.ts, iso(T0 + HOUR_MS));
    assert.equal((records[1] as LaunchRecord).since ?? null, null, "the age counts from the resume");
    assert.deepEqual([(records[1] as LaunchRecord).pane, (records[1] as LaunchRecord).session, (records[1] as LaunchRecord).id], ["w1:p1", "/s/weekly.jsonl", "weekly-w-1"]);
  });

  it("a worker whose prompt fails keeps its launch record as it was", async () => {
    const { h, clock, registryPath } = host({}, { w9: 1 });
    appendRegistry(registryPath, launch("w9"));
    await h!.workerStalled(launch("w9"), { message: "429", at: iso(T0 - 1000), source: "session" });
    clock.now = T0 + HOUR_MS;
    await h!.limits.tick();
    assert.equal((await readRegistry(registryPath)).length, 1);
  });

  it("reads a reset time from a usage report: the named window, else the used-up one", () => {
    const report = {
      status: "available" as const,
      windows: [
        { id: "five_hour", label: "Session", usedPct: 40, resetsAt: iso(T0 + HOUR_MS) },
        { id: "weekly", label: "Weekly (blocked)", usedPct: 100, resetsAt: iso(T0 + 50 * HOUR_MS) },
      ],
    };
    assert.equal(resetFromReport(report, "seven_day", T0), iso(T0 + 50 * HOUR_MS));
    assert.equal(resetFromReport(report, "five_hour", T0), iso(T0 + HOUR_MS));
    assert.equal(resetFromReport(report, null, T0), iso(T0 + 50 * HOUR_MS));
    assert.equal(resetFromReport({ status: "error", error: "x" }, null, T0), null);
  });
});

describe("app label", () => {
  it("Paused: rate limit, resumes HH:MM (weekday when not today)", () => {
    const at = new Date(2026, 11, 7, 14, 5);
    assert.equal(pausedLabel(at.toISOString(), new Date(2026, 11, 7, 9, 0).getTime()), "Paused: rate limit, resumes 14:05");
    assert.match(pausedLabel(at.toISOString(), new Date(2026, 11, 5, 9, 0).getTime()), /^Paused: rate limit, resumes Mon 14:05$/);
  });
});
