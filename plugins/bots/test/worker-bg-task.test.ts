/**
 * A Claude Code worker that waits on its own background shell (Bash run_in_background: a test suite,
 * a build) shows `idle`/`done` in herdr, and Claude Code's session record is not "busy" either
 * (measured 2026-12-04, 2.1.334; the same on 2.1.354: status "shell"). Its transcript says a background task started and
 * has not ended (no <task-notification>, no TaskStop): running, not finished("idle"). Up to a cap
 * (the launch's minutes, else 30): past it the worker is stalled and the stall-watch DM says
 * "background job running <N> min: <command>".
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BG_CAP_DEFAULT_MIN, liveBackgroundTask, readLiveBackgroundTask, scanAdded } from "../server/worker-bg-task";
import { sessionErrorReader } from "../server/worker-errors";
import { appendRegistry, parseRegistryLine, resolveWorker, type HerdrAgent, type LaunchRecord } from "../server/workers";
import { MAX_ATTEMPTS, WorkerNotifier } from "../server/worker-notify";

const ROOT = resolve(".test-tmp-worker-bg-task");
rmSync(ROOT, { recursive: true, force: true });
mkdirSync(ROOT, { recursive: true });
after(() => rmSync(ROOT, { recursive: true, force: true }));

const T0 = Date.parse("2026-12-04T02:00:00.000Z");
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const SID = "4076dfb2-a548-4ef5-82f0-6f741fba24a5";
const COMMAND = "cd plugins/bots && npm test > /tmp/bots-test.log 2>&1; npm run typecheck";

/** Transcript lines shaped like a real Claude Code 2.1.334 session that started a background Bash. */
function startLines(at: number, taskId = "bfbw9518l", toolId = "toolu_0113w2") {
  const out = `/x/tasks/${taskId}.output`;
  return [
    JSON.stringify({ type: "user", isSidechain: false, timestamp: iso(T0), message: { role: "user", content: "Read and carry out the brief" } }),
    JSON.stringify({
      type: "assistant",
      isSidechain: false,
      timestamp: iso(at - 1000),
      message: { role: "assistant", content: [{ type: "tool_use", id: toolId, name: "Bash", input: { command: COMMAND, description: "Run tests", run_in_background: true } }] },
    }),
    JSON.stringify({
      type: "user",
      isSidechain: false,
      timestamp: iso(at),
      message: {
        role: "user",
        content: [{ tool_use_id: toolId, type: "tool_result", content: `Command running in background with ID: ${taskId}. Output is being written to: ${out}. You will be notified when it completes.` }],
      },
      toolUseResult: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: taskId, backgroundOutputPath: out },
    }),
    JSON.stringify({ type: "assistant", isSidechain: false, timestamp: iso(at + 2000), message: { role: "assistant", content: [{ type: "text", text: "Tests are running; I'll wait for the notification." }] } }),
  ];
}
function notificationLines(at: number, taskId = "bfbw9518l", toolId = "toolu_0113w2", status = "completed") {
  const text = `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${toolId}</tool-use-id>\n<output-file>/x/tasks/${taskId}.output</output-file>\n<status>${status}</status>\n<summary>Background command "Run tests" ${status} (exit code 0)</summary>\n</task-notification>`;
  return [
    JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: iso(at), sessionId: SID, content: text }),
    JSON.stringify({ type: "attachment", isSidechain: false, timestamp: iso(at + 10), attachment: { type: "queued_command", prompt: text } }),
    JSON.stringify({ type: "assistant", isSidechain: false, timestamp: iso(at + 5000), message: { role: "assistant", content: [{ type: "text", text: "All tests pass." }] } }),
  ];
}

/** A Claude Code config dir with a transcript and (optionally) the session record of a live process. */
function ccConfig(name: string, lines: string[], record: { pid?: number; startedAt?: number; status?: string } | null = { pid: process.pid, startedAt: T0 - MIN, status: "shell" }) {
  const config = join(ROOT, name);
  mkdirSync(join(config, "projects", "-tmp-wt"), { recursive: true });
  mkdirSync(join(config, "sessions"), { recursive: true });
  const transcript = join(config, "projects", "-tmp-wt", `${SID}.jsonl`);
  writeFileSync(transcript, lines.join("\n") + "\n");
  if (record) {
    const pid = record.pid ?? process.pid;
    writeFileSync(join(config, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId: SID, startedAt: record.startedAt, status: record.status ?? "shell", kind: "interactive" }));
  }
  return transcript;
}

const launch = (extra: Partial<LaunchRecord> = {}): LaunchRecord => ({ v: 1, type: "launch", ts: iso(T0), worker: "emmet-agy-steer-queue", pane: "wSE:p1", bot: "emmet", engine: "cc", ...extra });
const agent = (status = "done"): HerdrAgent => ({ name: "emmet-agy-steer-queue", pane_id: "wSE:p1", agent_status: status, agent_session: null });
const ctx = (now: number, extra: object = {}) => ({ now, doneAt: null, reportAt: null, agents: [agent()], readError: sessionErrorReader, ...extra });

test("bg-task: transcript scan finds a started, unfinished background task; a notification or TaskStop ends it", () => {
  const running = liveBackgroundTask(startLines(T0 + 5 * MIN));
  assert.deepEqual(running, { id: "bfbw9518l", command: COMMAND, startedAt: iso(T0 + 5 * MIN) });
  assert.equal(liveBackgroundTask([...startLines(T0 + 5 * MIN), ...notificationLines(T0 + 9 * MIN)]), null);
  // killed: Claude Code still sends a notification (status killed); TaskStop alone also ends it
  assert.equal(liveBackgroundTask([...startLines(T0), ...notificationLines(T0 + MIN, "bfbw9518l", "toolu_0113w2", "killed")]), null);
  const stop = JSON.stringify({ type: "assistant", isSidechain: false, timestamp: iso(T0 + MIN), message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_s", name: "TaskStop", input: { task_id: "bfbw9518l" } }] } });
  assert.equal(liveBackgroundTask([...startLines(T0), stop]), null);
  // two tasks, the first finished: the second is live
  const two = [...startLines(T0, "b1", "toolu_1"), ...startLines(T0 + MIN, "b2", "toolu_2"), ...notificationLines(T0 + 2 * MIN, "b1", "toolu_1")];
  assert.equal(liveBackgroundTask(two)?.id, "b2");
  // a sidechain (subagent) task is not the worker's own; pi sessions have none
  const side = startLines(T0).map((l) => l.replace('"isSidechain":false', '"isSidechain":true'));
  assert.equal(liveBackgroundTask(side), null);
  assert.equal(liveBackgroundTask([JSON.stringify({ type: "message", message: { role: "assistant", content: [], stopReason: "toolUse" } })]), null);
});

test("bg-task: only while the Claude Code process that started it is alive", async () => {
  const lines = startLines(T0 + 5 * MIN);
  assert.equal((await readLiveBackgroundTask(ccConfig("alive", lines)))?.id, "bfbw9518l");
  // record of a dead process: its background shells died with it
  assert.equal(await readLiveBackgroundTask(ccConfig("dead", lines, { pid: 2 ** 22 + 12345, startedAt: T0 - MIN })), null);
  // a newer process (resumed later): the task belonged to the earlier one
  assert.equal(await readLiveBackgroundTask(ccConfig("resumed", lines, { startedAt: T0 + 6 * MIN })), null);
  // no session record at all: Claude Code is not running
  assert.equal(await readLiveBackgroundTask(ccConfig("norecord", lines, null)), null);
});

test("bg-task: idle/done Claude Code worker with a live background task is running; completed is finished(idle) as before", async () => {
  const now = T0 + 20 * MIN;
  const live = ccConfig("w-live", startLines(T0 + 5 * MIN));
  const view = await resolveWorker(launch({ session: live }), ctx(now));
  assert.equal(view.state, "running");
  assert.equal(view.herdr, "done");
  assert.equal(view.background?.command, COMMAND);

  const doneT = ccConfig("w-done", [...startLines(T0 + 5 * MIN), ...notificationLines(T0 + 9 * MIN)]);
  const finished = await resolveWorker(launch({ session: doneT }), ctx(now));
  assert.equal(finished.state, "finished");
  assert.equal(finished.reason, "idle");

  // reported, then a background job started after the report: running; one from before the report: finished
  assert.equal((await resolveWorker(launch({ session: live }), ctx(now, { reportAt: T0 + 4 * MIN }))).state, "running");
  const r = await resolveWorker(launch({ session: live }), ctx(now, { reportAt: T0 + 6 * MIN }));
  assert.equal(r.state, "finished");
  assert.equal(r.reason, "reported");
});

// 2026-12-11 (synthetic transcript, shaped like a real one): the worker started a long and a short job in the
// background, sent a progress report 6 s later (bot-dm, status done by default), then carried on (a Bash, a Read, and a
// turn on the short job's notification) while the long job ran. The long job started before the report, so it was taken
// for the reported job's leftover and the worker showed finished("reported"). A worker that calls tools after its report
// is still on the job: its live background task counts. One that stops at the report (text only after it) does not.
test("bg-task: a task started before a mid-job report still counts when the worker carried on after the report", async () => {
  const lines = readFileSync(join(import.meta.dirname, "fixtures", "cc-transcripts", "worker-mid-job-report.jsonl"), "utf8").trim().split("\n");
  const worker = (extra: Partial<LaunchRecord> = {}) =>
    launch({ worker: "test-worker", pane: "w1:p1", since: "2026-12-10T17:43:52.920Z", ts: "2026-12-10T17:43:57.936Z", minutes: 240, ...extra });
  const agents = [{ name: "test-worker", pane_id: "w1:p1", agent_status: "done", agent_session: null }];
  const reportAt = Date.parse("2026-12-11T00:56:34.537Z");
  const now = Date.parse("2026-12-11T01:09:14.969Z");
  const view = await resolveWorker(worker({ session: ccConfig("mid-job", lines) }), ctx(now, { reportAt, agents }));
  assert.equal(view.state, "running");
  assert.equal(view.background?.id, "bglong001");
  // Cut after the report and the worker's last words: it stopped there, so the task is the reported job's.
  const upToReport = lines.slice(0, lines.findIndex((l) => l.includes("Progress report sent.")) + 1);
  const stopped = await resolveWorker(worker({ session: ccConfig("mid-job-stopped", upToReport) }), ctx(now, { reportAt, agents }));
  assert.equal(stopped.state, "finished");
  assert.equal(stopped.reason, "reported");
});

test("bg-task cap: running under the launch's minutes (else 30), stalled past it", async () => {
  assert.equal(BG_CAP_DEFAULT_MIN, 30);
  const started = T0 + 5 * MIN;
  const live = ccConfig("w-cap", startLines(started));
  // no minutes recorded: 30
  assert.equal((await resolveWorker(launch({ session: live }), ctx(started + 29 * MIN))).state, "running");
  const over = await resolveWorker(launch({ session: live }), ctx(started + 31 * MIN));
  assert.equal(over.state, "stalled");
  assert.equal(over.error?.message, `background job running 31 min: ${COMMAND}`);
  // launch minutes recorded: they are the cap
  assert.equal((await resolveWorker(launch({ session: live, minutes: 60 }), ctx(started + 45 * MIN))).state, "running");
  assert.equal((await resolveWorker(launch({ session: live, minutes: 10 }), ctx(started + 11 * MIN))).state, "stalled");
  // the registry keeps minutes (positive whole numbers only)
  assert.equal((parseRegistryLine(JSON.stringify({ ...launch(), minutes: 45 })) as LaunchRecord).minutes, 45);
  assert.equal((parseRegistryLine(JSON.stringify({ ...launch(), minutes: -3 })) as LaunchRecord).minutes, undefined);
});

/** What a job's wait adds on 2.1.354: a request copy and a tool result with a screenshot, each hundreds of KB on one line. */
const bulk = (at: number, kb: number) => [
  JSON.stringify({ type: "api-request-blob", timestamp: iso(at), blob: "x".repeat(kb * 1024) }),
  JSON.stringify({ type: "user", isSidechain: false, timestamp: iso(at), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_img", content: [{ type: "image", source: { data: "y".repeat(kb * 1024) } }] }] } }),
];

// 2026-12-22: a 4 minute old job was 0.9 MB from the end of the transcript, out of the 512 KB that were read, and the
// waiting worker was called "stopped without reporting".
test("bg-task: a live job is found however far back it started; its end later is seen too", async () => {
  const at = T0 + 5 * MIN;
  const far = ccConfig("w-far", [...startLines(at), ...bulk(at + MIN, 400), ...bulk(at + 2 * MIN, 1500)]);
  const view = await resolveWorker(launch({ session: far }), ctx(at + 4 * MIN));
  assert.equal(view.state, "running");
  assert.deepEqual(view.background, { id: "bfbw9518l", command: COMMAND, startedAt: iso(at) });
  appendFileSync(far, notificationLines(at + 5 * MIN).join("\n") + "\n");
  assert.equal((await resolveWorker(launch({ session: far }), ctx(at + 6 * MIN))).reason, "idle");
});

test("bg-task: what was added is picked up between reads: a half-written line, reads at the same time, a replaced file", async () => {
  const lines = startLines(T0 + MIN);
  const path = ccConfig("w-grow", lines.slice(0, 2));
  assert.equal(await readLiveBackgroundTask(path), null);
  const half = Math.floor(lines[2]!.length / 2);
  appendFileSync(path, lines[2]!.slice(0, half));
  assert.equal(await readLiveBackgroundTask(path), null);
  appendFileSync(path, lines[2]!.slice(half) + "\n");
  const both = await Promise.all([readLiveBackgroundTask(path), readLiveBackgroundTask(path)]);
  assert.deepEqual(both.map((t) => [t?.id, t?.command]), [["bfbw9518l", COMMAND], ["bfbw9518l", COMMAND]]);
  writeFileSync(path, lines[0]! + "\n");
  assert.equal(await readLiveBackgroundTask(path), null);
});

test("bg-task: a second read takes only what was added to the transcript", async () => {
  const path = ccConfig("w-cost", [...startLines(T0 + MIN), ...bulk(T0 + 2 * MIN, 1500)]);
  const size = statSync(path).size;
  assert.equal((await scanAdded(path)).read, size);
  assert.equal((await scanAdded(path)).read, 0);
  const more = notificationLines(T0 + 3 * MIN).join("\n") + "\n";
  appendFileSync(path, more);
  const last = await scanAdded(path);
  assert.equal(last.read, Buffer.byteLength(more));
  assert.equal(last.task, null);
});

test("bg-task cap: stall-watch DMs 'background job running <N> min: <command>'; each repeat waits twice as long, from 30 min or the worker's cap", async () => {
  const dir = join(ROOT, "notify");
  mkdirSync(dir, { recursive: true });
  const registryPath = join(dir, "launches.jsonl");
  const noticesPath = join(dir, "worker-notices.jsonl");
  const started = T0 + 5 * MIN;
  const longCommand = `${COMMAND} ${"x".repeat(400)}`;
  const lines = startLines(started).map((l) => l.replace(JSON.stringify(COMMAND).slice(1, -1), JSON.stringify(longCommand).slice(1, -1)));
  const transcript = ccConfig("w-notify", lines);
  appendRegistry(registryPath, launch({ session: transcript, id: "l1" }));
  let now = T0 - 1; // first run before the launch: the launch is new
  const sent: Array<{ id: string; text: string }> = [];
  const n = new WorkerNotifier({
    registryPath,
    workersRoot: join(dir, "workers"),
    noticesPath,
    listHerdr: async () => [agent("idle")],
    readError: sessionErrorReader,
    readPane: async () => "",
    send: async (dm) => (sent.push(dm), true),
    now: () => now,
  });
  await n.check();
  now = started + 29 * MIN;
  const under = await n.check();
  assert.equal(sent.length, 0);
  assert.ok(under.nextAt !== null && under.nextAt <= now + 60_000, "rechecked soon, to catch the cap");
  now = started + 31 * MIN;
  await n.check();
  assert.equal(sent.length, 1);
  const first = sent[0]!.text.split("\n")[0]!;
  assert.match(first, /^background job running 31 min: cd plugins\/bots && npm test/);
  assert.ok(first.length < 200, "command truncated");
  assert.match(first, /…$/);
  // again 30 min later, then 60 min after that, each a new DM (new id), at most MAX_ATTEMPTS in all
  for (const gap of [30, 60]) {
    const before: number = sent.length;
    now += gap * MIN - 1000;
    await n.check();
    assert.equal(sent.length, before, `not before ${gap} min`);
    now += 1000;
    await n.check();
    assert.equal(sent.length, before + 1, `again after ${gap} min`);
  }
  now += 1000 * MIN;
  await n.check();
  assert.equal(sent.length, MAX_ATTEMPTS);
  assert.equal(new Set(sent.map((s) => s.id)).size, MAX_ATTEMPTS);
  assert.match(sent.at(-1)!.text, /^background job running \d+ min: /);
});

test("bg-task cap: a longer cap is the first gap; a failed DM is retried RETRY_MS apart with its id; a new job alerts at once", async () => {
  const dir = join(ROOT, "notify-gaps");
  mkdirSync(dir, { recursive: true });
  const registryPath = join(dir, "launches.jsonl");
  const started = T0 + 5 * MIN;
  const transcript = ccConfig("w-gaps", startLines(started));
  appendRegistry(registryPath, launch({ session: transcript, id: "l1", minutes: 90 }));
  let now = T0 - 1;
  let ok = false;
  const sent: string[] = [];
  const n = new WorkerNotifier({
    registryPath,
    workersRoot: join(dir, "workers"),
    noticesPath: join(dir, "worker-notices.jsonl"),
    listHerdr: async () => [agent("idle")],
    readError: sessionErrorReader,
    readPane: async () => "",
    send: async (dm) => (sent.push(dm.id), ok),
    now: () => now,
  });
  await n.check();
  const step = async (min: number) => ((now += min * MIN), await n.check(), sent.length);
  now = started;
  assert.equal(await step(91), 1); // the send fails
  assert.equal(await step(4), 1);
  ok = true;
  assert.equal(await step(1), 2);
  assert.equal(sent[0], sent[1], "same DM again");
  assert.equal(await step(89), 2);
  assert.equal(await step(1), 3); // 90 min after the delivered one
  assert.notEqual(sent[2], sent[1]);
  ok = false;
  assert.equal(await step(179), 3);
  assert.equal(await step(1), 4); // 180 min later; the send fails
  ok = true;
  assert.equal(await step(5), 5);
  assert.equal(sent[3], sent[4]);
  // the job ends and another starts: a new alert at its own cap, whatever the last gap was
  appendFileSync(transcript, [...notificationLines(now), ...startLines(now, "bnew", "toolu_new")].join("\n") + "\n");
  assert.equal(await step(89), 5);
  assert.equal(await step(1), 6);
});
