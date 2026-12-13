import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { run, type Deps } from "../bot-worker/cli";
import type { HerdrAgent } from "../server/workers";

function harness(env: NodeJS.ProcessEnv = {}, agents: HerdrAgent[] | null = []) {
  const state = mkdtempSync(join(tmpdir(), "bw-"));
  const out: string[] = [];
  const err: string[] = [];
  let now = Date.parse("2026-10-08T07:00:00.000Z");
  const deps: Deps = {
    env: { XDG_STATE_HOME: state, ...env },
    now: () => new Date(now),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    paneOf: (name) => agents?.find((a) => a.name === name)?.pane_id ?? null,
    listHerdr: async () => {
      if (!agents) throw new Error("down");
      return agents;
    },
  };
  return {
    deps,
    out,
    /** A delivered report from <worker> now (bot-dm worker outbox). */
    report: (worker: string) => {
      const dir = join(state, "bot-dm", "workers", worker);
      mkdirSync(dir, { recursive: true });
      const line = { v: 1, type: "status", id: "01M4D46C2MZ78GQQJFNTJEPM1D", ts: new Date(now).toISOString(), status: "started", detail: null };
      writeFileSync(join(dir, "outbox.jsonl"), `${JSON.stringify(line)}\n`, { flag: "a" });
    },
    err,
    tick: (ms: number) => (now += ms),
    registry: () =>
      readFileSync(join(state, "bot-dm", "launches.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l)),
  };
}

test("add: launcher from PASEO_AGENT_ID, pane from herdr", async () => {
  const h = harness({ PASEO_AGENT_ID: "agent-1" }, [{ name: "wp-x", pane_id: "w5:p2", agent_status: "working" }]);
  assert.equal(await run(["add", "wp-x"], h.deps), 0);
  assert.deepEqual(h.registry(), [
    { v: 1, type: "launch", ts: "2026-10-08T07:00:00.000Z", worker: "wp-x", pane: "w5:p2", agent: "agent-1", bot: null },
  ]);
  assert.equal(JSON.parse(h.out[0]!).ok, true);
});

test("add: --minutes (launch.sh's estimate, the background-job cap) is recorded; bad values refused", async () => {
  const h = harness({}, []);
  assert.equal(await run(["add", "wp-m", "--bot", "emmet-brickowski", "--minutes", "45"], h.deps), 0);
  assert.equal(h.registry()[0].minutes, 45);
  for (const bad of ["0", "ten", "1.5"]) assert.equal(await run(["add", "wp-m", "--bot", "emmet-brickowski", "--minutes", bad], h.deps), 2);
});

test("add: outside Paseo needs --bot; explicit --pane; bad names refused", async () => {
  const h = harness({}, []);
  assert.equal(await run(["add", "wp-y"], h.deps), 2);
  assert.match(h.err[0]!, /--bot/);
  assert.equal(await run(["add", "wp-y", "--bot", "emmet-brickowski", "--pane", "w1:p9"], h.deps), 0);
  assert.equal(h.registry()[0].bot, "emmet-brickowski");
  assert.equal(h.registry()[0].pane, "w1:p9");
  assert.equal(await run(["add", "../etc", "--bot", "x"], h.deps), 2);
  assert.equal(await run(["add", "ok", "--bot", "Bad Bot"], h.deps), 2);
  assert.equal(await run(["add", "ok", "--bot", "x", "--pane", "rm -rf"], h.deps), 2);
  assert.equal(await run(["add"], h.deps), 2);
  assert.equal(await run(["nope"], h.deps), 2);
});

test("add: herdr pane ids with letters after p9 (w73:pA) are accepted; malformed ones refused", async () => {
  const h = harness({}, [{ name: "wp-l", pane_id: "w73:pA", agent_status: "working" }]);
  assert.equal(await run(["add", "wp-l", "--bot", "emmet-brickowski"], h.deps), 0);
  assert.equal(h.registry()[0].pane, "w73:pA");
  assert.equal(await run(["add", "wp-m", "--bot", "emmet-brickowski", "--pane", "w7B:pZ3"], h.deps), 0);
  assert.equal(h.registry()[1].pane, "w7B:pZ3");
  for (const bad of ["w73:p", "w73:A", "w73pA", ":pA", "w73:p-A", "w73:pA;x"]) {
    assert.equal(await run(["add", "wp-n", "--bot", "emmet-brickowski", "--pane", bad], h.deps), 2, bad);
  }
});

test("add without a herdr pane warns but records; list and done", async () => {
  const agents: HerdrAgent[] = [{ name: "wp-z", pane_id: "w5:p3", agent_status: "working" }];
  const h = harness({ PASEO_AGENT_ID: "agent-1" }, agents);
  assert.equal(await run(["add", "ghost"], h.deps), 0);
  assert.match(JSON.parse(h.out[0]!).warning, /no herdr pane/);
  assert.equal(await run(["add", "wp-z"], h.deps), 0);
  h.out.length = 0;
  assert.equal(await run(["list"], h.deps), 0);
  // ghost has no herdr agent, so it is gone (finished) and hidden without --all.
  assert.deepEqual(JSON.parse(h.out[0]!).workers.map((w: any) => [w.worker, w.state]), [["wp-z", "running"]]);
  h.tick(1000);
  assert.equal(await run(["done", "wp-z"], h.deps), 0);
  h.out.length = 0;
  assert.equal(await run(["list", "--all"], h.deps), 0);
  assert.deepEqual(
    JSON.parse(h.out[0]!).workers.map((w: any) => [w.worker, w.state, w.reason]),
    [
      ["ghost", "finished", "gone"],
      ["wp-z", "finished", "done"],
    ],
  );
});

test("list shows a worker that stopped on an error as stalled (with the error); done clears it", async () => {
  const agents: HerdrAgent[] = [{ name: "wp-e", pane_id: "w85:p1", agent_status: "done" }];
  const h = harness({ PASEO_AGENT_ID: "agent-1" }, agents);
  const error = { message: "Request timed out.", at: "2026-10-08T07:10:00.000Z", source: "session" as const };
  h.deps.readError = async (agent) => (agent.pane_id === "w85:p1" ? error : null);
  assert.equal(await run(["add", "wp-e"], h.deps), 0);
  h.tick(15 * 60_000);
  h.out.length = 0;
  assert.equal(await run(["list"], h.deps), 0);
  const [row] = JSON.parse(h.out[0]!).workers;
  assert.equal(row.state, "stalled");
  assert.deepEqual(row.error, error);
  assert.equal(await run(["done", "wp-e"], h.deps), 0);
  h.out.length = 0;
  assert.equal(await run(["list"], h.deps), 0);
  assert.deepEqual(JSON.parse(h.out[0]!).workers, []);
  h.out.length = 0;
  assert.equal(await run(["list", "--all"], h.deps), 0);
  assert.deepEqual(JSON.parse(h.out[0]!).workers.map((w: any) => [w.state, w.reason]), [["finished", "done"]]);
});

test("add --session records a Claude Code worker's transcript; list reads it (herdr reports no session)", async () => {
  const agents: HerdrAgent[] = [{ name: "cc-w", pane_id: "w85:p1", agent_status: "working", agent_session: null }];
  const h = harness({ PASEO_AGENT_ID: "agent-1" }, agents);
  const transcript = join(mkdtempSync(join(tmpdir(), "bw-cc-")), "ca2a49c7.jsonl");
  const fixture = readFileSync(join(import.meta.dirname, "fixtures", "cc-transcripts", "worker-overloaded-529.jsonl"), "utf8");
  // the error in the fixture is from 2026-11-18; the launch must come before it
  h.tick(Date.parse("2026-11-18T06:40:00.000Z") - Date.parse("2026-10-08T07:00:00.000Z"));
  assert.equal(await run(["add", "cc-w", "--session", transcript], h.deps), 0);
  assert.equal(h.registry()[0].session, transcript);
  assert.equal(await run(["add", "cc-x", "--session", "relative.jsonl"], h.deps), 2);
  writeFileSync(transcript, fixture);
  agents[0]!.agent_status = "idle";
  h.tick(15 * 60_000);
  h.out.length = 0;
  assert.equal(await run(["list"], h.deps), 0); // default reader: session files only, as in tests
  const [row] = JSON.parse(h.out[0]!).workers;
  assert.equal(row.state, "stalled");
  assert.equal(row.error.source, "session");
  assert.match(row.error.message, /529 Overloaded/);
});

test("list: a worker that reported is still listed while herdr shows it working (settings-back)", async () => {
  const agents: HerdrAgent[] = [{ name: "settings-back", pane_id: "w9F:p1", agent_status: "working" }];
  const h = harness({ PASEO_AGENT_ID: "agent-1" }, agents);
  assert.equal(await run(["add", "settings-back"], h.deps), 0);
  const list = async () => {
    h.out.length = 0;
    assert.equal(await run(["list", "--all"], h.deps), 0);
    return JSON.parse(h.out[0]!).workers.map((w: any) => [w.state, w.reason ?? null]);
  };
  h.tick(40 * 60_000);
  h.report("settings-back"); // mid-job report
  assert.deepEqual(await list(), [["running", null]]);
  agents[0]!.agent_status = "done";
  h.tick(60_000);
  assert.deepEqual(await list(), [["finished", "reported"]]);
  agents[0]!.agent_status = "working"; // prompted again
  h.tick(3 * 60_000);
  assert.deepEqual(await list(), [["running", null]]);
  h.out.length = 0;
  assert.equal(await run(["list"], h.deps), 0);
  assert.equal(JSON.parse(h.out[0]!).workers.length, 1);
  agents[0]!.agent_status = "idle";
  h.report("settings-back"); // final report
  assert.deepEqual(await list(), [["finished", "reported"]]);
});

test("bin/bot-worker list --all through a pipe prints the whole JSON (no 64 KiB cut)", async () => {
  const { spawnSync } = await import("node:child_process");
  const state = mkdtempSync(join(tmpdir(), "bw-pipe-"));
  mkdirSync(join(state, "bot-dm"), { recursive: true });
  const ts = new Date().toISOString();
  const lines = Array.from({ length: 900 }, (_, i) =>
    JSON.stringify({ v: 1, type: "launch", ts, worker: `pipe-worker-${i}`, pane: `w1:p${i}`, agent: null, bot: "emmet-brickowski", cwd: `/tmp/a-long-folder-name-for-padding/${"x".repeat(40)}` }),
  );
  writeFileSync(join(state, "bot-dm", "launches.jsonl"), `${lines.join("\n")}\n`);
  const bin = join(import.meta.dirname, "..", "bin", "bot-worker.mjs");
  const run = spawnSync(process.execPath, [bin, "list", "--all"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, XDG_STATE_HOME: state, PASEO_BOTS_HERDR: "/bin/false" },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.stdout.length > 65536, `only ${run.stdout.length} bytes`);
  assert.equal(JSON.parse(run.stdout).workers.length, 900);
});

test("add --launch-id --since records launch.sh's id and start time; bad values refused", async () => {
  const h = harness({}, [{ name: "wp-r", pane_id: "w5:p3", agent_status: "idle" }]);
  assert.equal(await run(["add", "wp-r", "--bot", "emmet-brickowski", "--launch-id", "wp-r-01JD3", "--since", "2026-10-08T06:59:58.123Z"], h.deps), 0);
  const record = h.registry()[0];
  assert.equal(record.id, "wp-r-01JD3");
  assert.equal(record.since, "2026-10-08T06:59:58.123Z");
  assert.equal(await run(["add", "wp-r", "--bot", "emmet-brickowski", "--since", "yesterday"], h.deps), 2);
  assert.equal(await run(["add", "wp-r", "--bot", "emmet-brickowski", "--since", "2026-10-08T07:30:00.000Z"], h.deps), 2, "a start after the record is refused");
  assert.equal(await run(["add", "wp-r", "--bot", "emmet-brickowski", "--launch-id", "bad id"], h.deps), 2);
});

test("add --engine agy --session-id records an Antigravity worker and its conversation id; other engines refused", async () => {
  const h = harness({}, [{ name: "agy-w", pane_id: "w5:p4", agent_status: "working" }]);
  assert.equal(await run(["add", "agy-w", "--bot", "emmet-brickowski", "--engine", "agy", "--session-id", "19643edd-7aff-4196-8121-def1ed298545"], h.deps), 0);
  const record = h.registry()[0];
  assert.equal(record.engine, "agy");
  assert.equal(record.sessionId, "19643edd-7aff-4196-8121-def1ed298545");
  assert.equal(await run(["add", "codex-w", "--bot", "emmet-brickowski", "--engine", "codex", "--session-id", "01a268e3-e5e3-7901-80c1-bf9cbb91361c"], h.deps), 0);
  assert.equal(h.registry()[1].engine, "codex");
  assert.equal(await run(["add", "agy-w", "--bot", "emmet-brickowski", "--engine", "gemini"], h.deps), 2);
  assert.match(h.err.join("\n"), /--engine must be pi, cc, agy or codex/);
  // A registry read keeps the engine (resume hints need it).
  assert.equal(await run(["list", "--all"], h.deps), 0);
  assert.ok(h.out.some((l) => l.includes("agy-w")), h.out.join("\n"));
});

// 2026-12-11 (two workers seen in use): launch.sh's full record, then 0.15 s later the bot's own bare
// `bot-worker add <name>` (SKILL.md and the bot prompt told it to): the bare record became the latest launch, without
// session, engine or minutes, so the background-task and stall checks had nothing to read.
const FULL = [
  "--pane", "w1:p1", "--bot", "test-bot", "--session", "/home/user/.claude/projects/-tmp-wt/sess-0001.jsonl",
  "--launch-id", "test-worker-0001", "--since", "2026-10-08T06:59:55.000Z", "--engine", "cc", "--session-id", "sess-0001", "--minutes", "240",
];

test("add: a bare add after launch.sh's full record for the same pane keeps the launch's fields", async () => {
  const h = harness({ PASEO_AGENT_ID: "agent-1" }, [{ name: "test-worker", pane_id: "w1:p1", agent_status: "working" }]);
  assert.equal(await run(["add", "test-worker", ...FULL], h.deps), 0);
  h.tick(150);
  assert.equal(await run(["add", "test-worker"], h.deps), 0);
  const [full, bare] = h.registry();
  assert.deepEqual(bare, { ...full, ts: "2026-10-08T07:00:00.150Z" });
  // Hours later, again: still the same launch.
  h.tick(7 * 3600_000);
  assert.equal(await run(["add", "test-worker"], h.deps), 0);
  assert.equal(h.registry()[2].minutes, 240);
  assert.equal(h.registry()[2].since, "2026-10-08T06:59:55.000Z");
});

test("add: no merge across a done, another pane or another launch id", async () => {
  const h = harness({ PASEO_AGENT_ID: "agent-1" }, [{ name: "test-worker", pane_id: "w1:p1", agent_status: "working" }]);
  assert.equal(await run(["add", "test-worker", ...FULL], h.deps), 0);
  assert.equal(await run(["add", "test-worker", "--pane", "w1:p2"], h.deps), 0);
  assert.equal(h.registry()[1].minutes, undefined);
  assert.equal(await run(["add", "test-worker", ...FULL], h.deps), 0);
  assert.equal(await run(["done", "test-worker"], h.deps), 0);
  h.tick(1);
  assert.equal(await run(["add", "test-worker"], h.deps), 0);
  assert.equal(h.registry()[4].minutes, undefined);
  h.tick(1);
  assert.equal(await run(["add", "test-worker", ...FULL], h.deps), 0);
  assert.equal(await run(["add", "test-worker", "--pane", "w1:p1", "--launch-id", "test-worker-new", "--bot", "test-bot"], h.deps), 0);
  assert.equal(h.registry()[6].minutes, undefined);
  assert.equal(h.registry()[6].id, "test-worker-new");
});
