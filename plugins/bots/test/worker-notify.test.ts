/**
 * server/worker-notify.ts: one system DM to the owning bot per (worker, launch, condition) for
 * workers stuck without reporting (blocked ≥60 s, idle past grace, stalled on an error, gone),
 * claimed before sending; herdr event subscription with a 30 s fallback tick and resubscription
 * after a herdr server restart.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server, type Socket } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { GRACE_MS, appendJsonl, appendRegistry, type HerdrAgent, type LaunchRecord } from "../server/workers";
import type { ErrorReader, StallError } from "../server/worker-errors";
import {
  BLOCKED_MS,
  MAX_ATTEMPTS,
  NOTIFY_SENDER,
  RETRY_MS,
  HerdrEventWatch,
  WorkerNotifier,
  WorkerNotifyService,
  herdrSocketPath,
  lastAssistantText,
  noticeKey,
  stalledHint,
} from "../server/worker-notify";

const T0 = Date.parse("2026-11-28T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "worker-notify-"));
  const registryPath = join(root, "launches.jsonl");
  const workersRoot = join(root, "workers");
  const noticesPath = join(root, "worker-notices.jsonl");
  const legacyPath = join(root, "stalls.jsonl");
  let now = T0;
  let agents: HerdrAgent[] | null = [];
  let error: StallError | "working" | null = null;
  let pane = "line 1\nline 2\n";
  const sent: Array<{ to: string; id: string; text: string; noticesAtSend: string }> = [];
  let sendOk = true;
  const notifier = (extra: Partial<ConstructorParameters<typeof WorkerNotifier>[0]> = {}) =>
    new WorkerNotifier({
      registryPath,
      workersRoot,
      noticesPath,
      legacyPaths: [legacyPath],
      listHerdr: async () => {
        if (agents === null) throw new Error("herdr down");
        return agents;
      },
      readError: (async () => error) as ErrorReader,
      readPane: async () => pane,
      send: async (dm) => {
        sent.push({ ...dm, noticesAtSend: existsSync(noticesPath) ? readFileSync(noticesPath, "utf8") : "" });
        return sendOk;
      },
      now: () => now,
      ...extra,
    });
  const launch = (worker: string, at: number, extra: Partial<LaunchRecord> = {}) => {
    const record: LaunchRecord = { v: 1, type: "launch", ts: iso(at), worker, pane: "w1:p1", bot: "bitzer", id: `${worker}-abc`, ...extra };
    appendRegistry(registryPath, record);
    return record;
  };
  const report = (worker: string, at: number, status?: "blocked") => {
    const outbox = join(workersRoot, worker, "outbox.jsonl");
    mkdirSync(join(workersRoot, worker), { recursive: true });
    const id = `m${at}`;
    appendJsonl(outbox, { type: "message", id, ...(status ? { report_status: status } : {}) });
    appendJsonl(outbox, { type: "status", id, ts: iso(at), status: "steered" });
  };
  return {
    root,
    registryPath,
    noticesPath,
    legacyPath,
    sent,
    notifier,
    launch,
    report,
    set now(v: number) {
      now = v;
    },
    get now() {
      return now;
    },
    set agents(v: HerdrAgent[] | null) {
      agents = v;
    },
    set error(v: StallError | "working" | null) {
      error = v;
    },
    set pane(v: string) {
      pane = v;
    },
    set sendOk(v: boolean) {
      sendOk = v;
    },
  };
}

const agent = (name: string, status: string, extra: Partial<HerdrAgent> = {}): HerdrAgent => ({ name, pane_id: "w1:p1", agent_status: status, ...extra });

test("worker-notify: blocked ≥60 s gets one DM with the last pane lines", async () => {
  const f = fixture();
  f.launch("tmp-w", T0 - 10 * 60_000);
  const n = f.notifier();
  f.agents = [agent("tmp-w", "blocked")];
  f.pane = Array.from({ length: 30 }, (_, i) => `pane line ${i + 1}`).join("\n") + "\n\n";
  let r = await n.check();
  assert.equal(f.sent.length, 0, "not yet blocked for 60 s");
  assert.deepEqual(r.panes, ["w1:p1"]);
  assert.equal(r.nextAt, T0 + BLOCKED_MS);
  f.now = T0 + 30_000;
  await n.check();
  assert.equal(f.sent.length, 0);
  f.now = T0 + BLOCKED_MS;
  await n.check();
  assert.equal(f.sent.length, 1);
  const dm = f.sent[0]!;
  assert.equal(dm.to, "bitzer");
  assert.match(dm.text, /tmp-w/);
  assert.match(dm.text, /waiting on a prompt/);
  assert.match(dm.text, /pane line 30/);
  assert.match(dm.text, /pane line 16/);
  assert.doesNotMatch(dm.text, /pane line 15\b/, "about the last 15 lines only");
  // Claim before send, with the DM id the send uses.
  assert.match(dm.noticesAtSend, new RegExp(`"type":"notice".*"dm":"${dm.id}"`));
  f.now = T0 + 5 * 60_000;
  await n.check();
  assert.equal(f.sent.length, 1, "once per worker, launch and condition");
});

test("worker-notify: blocked that clears before 60 s sends nothing; a worker that reported blocked is not re-notified", async () => {
  const f = fixture();
  f.launch("tmp-w", T0 - 10 * 60_000);
  const n = f.notifier();
  f.agents = [agent("tmp-w", "blocked")];
  await n.check();
  f.now = T0 + 30_000;
  f.agents = [agent("tmp-w", "working")];
  await n.check();
  f.now = T0 + 45_000;
  f.agents = [agent("tmp-w", "blocked")];
  await n.check();
  f.now = T0 + 90_000;
  await n.check();
  assert.equal(f.sent.length, 0, "blocked again at +45 s: its 60 s start over");
  f.now = T0 + 106_000;
  await n.check();
  assert.equal(f.sent.length, 1);

  const g = fixture();
  g.launch("tmp-x", T0 - 10 * 60_000);
  g.report("tmp-x", T0 - 60_000, "blocked");
  g.agents = [agent("tmp-x", "idle")];
  const m = g.notifier();
  await m.check();
  g.now = T0 + 10 * 60_000;
  await m.check();
  assert.equal(g.sent.length, 0, "it reported it is stuck: its bot already knows");
});

test("worker-notify: idle past grace with no report: 'stopped without reporting; last message: …'", async () => {
  const f = fixture();
  const session = join(f.root, "s.jsonl");
  writeFileSync(
    session,
    [
      { type: "message", timestamp: iso(T0 - 70_000), message: { role: "user", content: [{ type: "text", text: "go" }] } },
      { type: "message", timestamp: iso(T0 - 60_000), message: { role: "assistant", content: [{ type: "text", text: "Shall I also refactor the parser?" }], stopReason: "stop" } },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n") + "\n",
  );
  f.launch("tmp-w", T0 - GRACE_MS + 30_000);
  f.agents = [agent("tmp-w", "idle", { agent_session: { kind: "path", value: session } })];
  const n = f.notifier();
  const r = await n.check();
  assert.equal(f.sent.length, 0, "within grace");
  assert.equal(r.nextAt, T0 + 30_000, "looked at again when grace ends");
  f.now = T0 + 31_000;
  await n.check();
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0]!.text, /stopped without reporting; last message: "Shall I also refactor the parser\?"/);
  await n.check();
  assert.equal(f.sent.length, 1);
});

test("worker-notify: idle without a session file: the last message from the pane, without the TUI chrome", async () => {
  const f = fixture();
  f.launch("tmp-w", T0 - 10 * 60_000);
  f.agents = [agent("tmp-w", "idle")];
  f.pane = [
    "❯ fix the parser",
    "",
    "● I fixed the parser and the tests pass.",
    "  Shall I commit?",
    "",
    "──────────────────────────────────────────────",
    "❯ ",
    "──────────────────────────────────────────────",
    "  ~/code/x",
    "  ⏵⏵ auto mode on (shift+tab to cycle)",
  ].join("\n");
  await f.notifier().check();
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0]!.text, /last message: "I fixed the parser and the tests pass\. Shall I commit\?"/);
});

test("worker-notify: a reported or done worker gets nothing", async () => {
  const f = fixture();
  f.launch("tmp-r", T0 - 10 * 60_000);
  f.report("tmp-r", T0 - 5 * 60_000);
  f.launch("tmp-d", T0 - 10 * 60_000, { pane: "w1:p2" });
  appendRegistry(f.registryPath, { v: 1, type: "done", ts: iso(T0 - 60_000), worker: "tmp-d" });
  f.agents = [agent("tmp-r", "idle")];
  const n = f.notifier();
  await n.check();
  f.agents = [];
  await n.check();
  assert.equal(f.sent.length, 0);
});

test("worker-notify: stalled on 401 says sign in again; 429 gives the reset time; a new error is a new DM", async () => {
  const f = fixture();
  f.launch("tmp-w", T0 - 10 * 60_000);
  f.agents = [agent("tmp-w", "idle")];
  f.error = { message: "401 authentication_error: OAuth token has expired", at: iso(T0 - 60_000), source: "session" };
  const n = f.notifier();
  await n.check();
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0]!.text, /stopped on an error/);
  assert.match(f.sent[0]!.text, /OAuth token has expired/);
  assert.match(f.sent[0]!.text, /sign in again/);
  await n.check();
  assert.equal(f.sent.length, 1);
  f.error = { message: "429 rate_limit_error: usage limit reached, resets at 3pm (Europe/Berlin)", at: iso(T0 + 1000), source: "session" };
  f.now = T0 + 2000;
  await n.check();
  assert.equal(f.sent.length, 2, "another error after a resume: its own DM");
  assert.match(f.sent[1]!.text, /resets at 3pm \(Europe\/Berlin\)/);
});

test("worker-notify: a rate-limited stall goes to auto-resume and the DM says the bot need not prompt it", async () => {
  const f = fixture();
  f.launch("tmp-w", T0 - 10 * 60_000);
  f.agents = [agent("tmp-w", "idle")];
  const error = { message: "429 Too Many Requests", at: iso(T0 - 60_000), source: "session" as const };
  f.error = error;
  const taken: Array<{ worker: string; error: StallError }> = [];
  const n = f.notifier({
    rateLimited: async (l, e) => {
      taken.push({ worker: l.worker, error: e });
      return iso(T0 + 3_600_000);
    },
  });
  await n.check();
  assert.deepEqual(taken, [{ worker: "tmp-w", error }]);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0]!.text, /resumes it automatically when the limit resets \(about 2026-11-28T11:00:00Z\); you need not prompt it/);
  f.error = { message: "401 authentication_error", at: iso(T0), source: "session" };
  f.now = T0 + 1000;
  await n.check();
  assert.equal(taken.length, 1, "not a rate limit: not taken");
});

test("worker-notify: stalledHint", () => {
  assert.match(stalledHint("API Error: 401 Unauthorized")!, /sign in again/);
  assert.match(stalledHint("429 Too Many Requests; try again in 42 minutes")!, /try again in 42 minutes/);
  assert.match(stalledHint("rate limit exceeded")!, /reset time unknown/);
  assert.match(stalledHint("● Login expired · Please run /login")!, /sign in again/);
  assert.match(stalledHint("Not logged in · run /login")!, /sign in again/);
  assert.equal(stalledHint("socket hang up"), null);
});

test("worker-notify: gone gives the resume command (pi session id, Claude Code --resume)", async () => {
  const f = fixture();
  f.launch("tmp-pi", T0 - 10 * 60_000, { engine: "pi", sessionId: "tmp-pi-20261128-095000", cwd: "/work/a" });
  f.launch("tmp-cc", T0 - 10 * 60_000, { pane: "w1:p2", engine: "cc", sessionId: "6f1c0d3e-1111-2222-3333-444455556666" });
  f.agents = [];
  const n = f.notifier();
  await n.check();
  assert.equal(f.sent.length, 2);
  const pi = f.sent.find((d) => d.text.includes("tmp-pi"))!;
  const cc = f.sent.find((d) => d.text.includes("tmp-cc"))!;
  assert.match(pi.text, /is gone/);
  assert.match(pi.text, /herdr agent start tmp-pi --kind pi --pane <pane> --timeout 60000 -- .*--session-id tmp-pi-20261128-095000 --name tmp-pi/);
  assert.match(pi.text, /\/work\/a/);
  assert.match(cc.text, /herdr agent start tmp-cc --kind claude --pane <pane> --timeout 60000 -- --resume 6f1c0d3e-1111-2222-3333-444455556666/);
  await n.check();
  assert.equal(f.sent.length, 2);
});

test("worker-notify: herdr unreadable: nothing judged, nothing sent", async () => {
  const f = fixture();
  f.launch("tmp-w", T0 - 10 * 60_000);
  f.agents = null;
  const r = await f.notifier().check();
  assert.equal(r.herdr, false);
  assert.equal(f.sent.length, 0);
});

test("worker-notify: failed send is retried with the same DM id, RETRY_MS apart, at most MAX_ATTEMPTS times", async () => {
  const f = fixture();
  f.launch("tmp-w", T0 - 10 * 60_000);
  f.agents = [];
  f.sendOk = false;
  const n = f.notifier();
  await n.check();
  await n.check();
  assert.equal(f.sent.length, 1, "not again before RETRY_MS");
  for (let i = 1; i < MAX_ATTEMPTS + 2; i++) {
    f.now = T0 + i * RETRY_MS;
    await n.check();
  }
  assert.equal(f.sent.length, MAX_ATTEMPTS);
  assert.equal(new Set(f.sent.map((d) => d.id)).size, 1);
});

test("worker-notify: a stall fleet-overlay's stall-watch already sent (stalls.jsonl) is not sent again", async () => {
  const f = fixture();
  const l = f.launch("tmp-w", T0 - 10 * 60_000);
  const at = iso(T0 - 60_000);
  appendJsonl(f.legacyPath, { v: 1, type: "stall-sent", ts: iso(T0 - 30_000), key: `tmp-w|${l.ts}|${at}`, dm: "01OLD" });
  f.agents = [agent("tmp-w", "idle")];
  f.error = { message: "overloaded", at, source: "session" };
  await f.notifier().check();
  assert.equal(f.sent.length, 0);
});

test("worker-notify: launches from before the notifier's first run get no blocked/idle/gone DM (no flood on install)", async () => {
  const f = fixture();
  f.launch("tmp-old", T0 - 60 * 60_000);
  f.agents = [];
  await f.notifier().check();
  assert.equal(f.sent.length, 0);
  // A launch after the first run is watched, also by a new notifier (plugin reload).
  f.now = T0 + 60_000;
  f.launch("tmp-new", T0 + 1000, { pane: "w1:p3" });
  await f.notifier().check();
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0]!.text, /tmp-new/);
});

test("worker-notify: owner from ownerOf when the launch names no bot; none: no DM", async () => {
  const f = fixture();
  f.launch("tmp-a", T0 - 10 * 60_000, { bot: null, agent: "agent-1" });
  f.launch("tmp-b", T0 - 10 * 60_000, { bot: null, agent: "agent-2", pane: "w1:p2" });
  f.agents = [];
  await f.notifier({ ownerOf: async (id) => (id === "agent-1" ? "emmet" : null) }).check();
  assert.deepEqual(f.sent.map((d) => d.to), ["emmet"]);
});

test("worker-notify: noticeKey", () => {
  assert.equal(noticeKey({ worker: "w", launchId: "w-1", since: "S" }, "gone"), "w|w-1|gone");
  assert.equal(noticeKey({ worker: "w", launchId: null, since: "S" }, "blocked"), "w|S|blocked");
  assert.equal(noticeKey({ worker: "w", launchId: "w-1", since: "S" }, "stalled", "E"), "w|w-1|stalled|E");
});

test("worker-notify: lastAssistantText reads pi and Claude Code sessions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "worker-notify-last-"));
  const cc = join(dir, "cc.jsonl");
  writeFileSync(
    cc,
    [
      { type: "assistant", message: { content: [{ type: "text", text: "Done with step one." }] } },
      { type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "subagent" }] } },
      { type: "user", message: { content: [{ type: "tool_result", content: "x" }] } },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n") + "\n",
  );
  assert.equal(await lastAssistantText(cc), "Done with step one.");
  assert.equal(await lastAssistantText(join(dir, "missing.jsonl")), null);
  // behind a line longer than any window (a tool result with a big image)
  writeFileSync(cc, `${readFileSync(cc, "utf8")}${JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "é".repeat(1024 * 1024) }] } })}\n`);
  assert.equal(await lastAssistantText(cc), "Done with step one.");
});

test("worker-notify: herdrSocketPath: HERDR_SOCKET_PATH, else the named or default session from herdr session list", async () => {
  const list = JSON.stringify({
    sessions: [
      { default: true, name: "default", running: true, socket_path: "/h/herdr.sock" },
      { default: false, name: "paseo-bots", running: true, socket_path: "/h/sessions/paseo-bots/herdr.sock" },
    ],
  });
  const run = async () => list;
  assert.equal(await herdrSocketPath({ HERDR_SOCKET_PATH: "/x.sock" }, run), "/x.sock");
  assert.equal(await herdrSocketPath({ HERDR_SESSION: "paseo-bots" }, run), "/h/sessions/paseo-bots/herdr.sock");
  assert.equal(await herdrSocketPath({}, run), "/h/herdr.sock");
  assert.equal(await herdrSocketPath({ HERDR_SESSION: "nope" }, run), null);
  assert.equal(await herdrSocketPath({}, async () => Promise.reject(new Error("no herdr"))), null);
});

/** A fake herdr socket server: answers events.subscribe, records requests, can push events. */
function fakeHerdr(path: string, opts: { missing?: string[] } = {}) {
  const requests: any[] = [];
  const clients = new Set<Socket>();
  const server: Server = createServer((socket) => {
    clients.add(socket);
    socket.on("close", () => clients.delete(socket));
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const req = JSON.parse(line);
        requests.push(req);
        const subs: any[] = req.params?.subscriptions ?? [];
        const bad = subs.findIndex((s) => s.pane_id && opts.missing?.includes(s.pane_id));
        if (bad >= 0) {
          socket.end(JSON.stringify({ id: `${req.id}:sub:${bad}:probe`, error: { code: "pane_not_found", message: `pane ${subs[bad].pane_id} not found` } }) + "\n");
          continue;
        }
        socket.write(JSON.stringify({ id: req.id, result: { type: "subscription_started" } }) + "\n");
      }
    });
  });
  return {
    requests,
    listen: () => new Promise<void>((resolve) => server.listen(path, () => resolve())),
    emit: (event: object) => {
      for (const c of clients) c.write(JSON.stringify(event) + "\n");
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of clients) c.destroy();
        server.close(() => resolve());
      }),
  };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await wait(10);
  }
}

test("worker-notify: HerdrEventWatch subscribes to agent status per pane plus pane/tab/workspace closes and passes events on", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wn-sock-"));
  const sock = join(dir, "herdr.sock");
  const herdr = fakeHerdr(sock);
  await herdr.listen();
  const events: any[] = [];
  const watch = new HerdrEventWatch({ socketPath: async () => sock, onEvent: (e) => events.push(e) });
  assert.equal(await watch.watch(["w1:p1", "w1:p2"]), true);
  assert.equal(watch.subscribed, true);
  const req = herdr.requests[0];
  assert.equal(req.method, "events.subscribe");
  assert.deepEqual(req.params.subscriptions, [
    { type: "pane.agent_status_changed", pane_id: "w1:p1" },
    { type: "pane.agent_status_changed", pane_id: "w1:p2" },
    { type: "pane.exited" },
    { type: "pane.closed" },
    // herdr 0.9 sends no pane.closed when a whole tab or workspace closes (live, 28 Nov)
    { type: "tab.closed" },
    { type: "workspace.closed" },
  ]);
  herdr.emit({ event: "pane.agent_status_changed", data: { pane_id: "w1:p1", agent_status: "blocked" } });
  await until(() => events.length === 1);
  assert.equal(events[0].event, "pane.agent_status_changed");
  // Same panes: no new subscription.
  assert.equal(await watch.watch(["w1:p2", "w1:p1"]), true);
  assert.equal(herdr.requests.length, 1);
  watch.stop();
  await herdr.close();
});

test("worker-notify: HerdrEventWatch drops a pane herdr no longer has and subscribes to the rest", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wn-sock-"));
  const sock = join(dir, "herdr.sock");
  const herdr = fakeHerdr(sock, { missing: ["w1:p9"] });
  await herdr.listen();
  const watch = new HerdrEventWatch({ socketPath: async () => sock, onEvent: () => {} });
  assert.equal(await watch.watch(["w1:p1", "w1:p9"]), true);
  assert.deepEqual(herdr.requests.at(-1).params.subscriptions.map((s: any) => s.pane_id ?? s.type), ["w1:p1", "pane.exited", "pane.closed", "tab.closed", "workspace.closed"]);
  watch.stop();
  await herdr.close();
});

test("worker-notify: service falls back to the tick without herdr, and resubscribes after a herdr server restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wn-sock-"));
  const sock = join(dir, "herdr.sock");
  let checks = 0;
  const notifier = {
    check: async () => {
      checks++;
      return { panes: ["w1:p1"], nextAt: null, herdr: true };
    },
  };
  const watch = new HerdrEventWatch({ socketPath: async () => (existsSync(sock) ? sock : null), onEvent: () => service.poke() });
  const service = new WorkerNotifyService({ notifier, watch, tickMs: 40, debounceMs: 5, safetyMs: 60_000 });
  service.start();
  // No herdr socket: every tick is a full check (fallback).
  await until(() => checks >= 3);
  assert.equal(watch.subscribed, false);

  const herdr = fakeHerdr(sock);
  await herdr.listen();
  await until(() => watch.subscribed);
  // Subscribed: ticks no longer check; an event does.
  await wait(60);
  const before = checks;
  await wait(150);
  assert.ok(checks <= before + 1, `ticks kept checking while subscribed (${before} → ${checks})`);
  herdr.emit({ event: "pane.exited", data: { pane_id: "w1:p1" } });
  await until(() => checks > before + 0);
  const subs = herdr.requests.length;

  // herdr server restart: the subscription drops, ticks check again, and a new subscription is made.
  await herdr.close();
  rmSync(sock, { force: true });
  await until(() => !watch.subscribed);
  const down = checks;
  await until(() => checks >= down + 2);
  const again = fakeHerdr(sock);
  await again.listen();
  await until(() => watch.subscribed && again.requests.length >= 1);
  assert.equal(again.requests[0].method, "events.subscribe");
  assert.ok(subs >= 1);
  const c = checks;
  again.emit({ event: "pane.closed", data: { pane_id: "w1:p1" } });
  await until(() => checks > c);
  service.stop();
  await again.close();
});

test("worker-notify: sender identity", () => {
  assert.equal(NOTIFY_SENDER, "worker:stall-watch");
});

test("worker-notify: gone agy worker: resume with agy --conversation <id>; none recorded: launch again (no crash)", async () => {
  const f = fixture();
  f.launch("tmp-agy", T0 - 10 * 60_000, { pane: "w1:p3", engine: "agy", sessionId: "19643edd-7aff-4196-8121-def1ed298545" });
  f.launch("tmp-agy2", T0 - 10 * 60_000, { pane: "w1:p4", engine: "agy" });
  f.agents = [];
  await f.notifier().check();
  assert.equal(f.sent.length, 2);
  const withId = f.sent.find((d) => d.text.includes("tmp-agy "))!;
  const without = f.sent.find((d) => d.text.includes("tmp-agy2"))!;
  assert.match(withId.text, /herdr agent start tmp-agy --kind agy --pane <pane> --timeout 60000 -- --conversation 19643edd-7aff-4196-8121-def1ed298545 --model gemini-4-neon-high --dangerously-skip-permissions/);
  assert.match(without.text, /launch\.sh --engine agy .*cannot resume by id/);
});

test("worker-notify: a report the worker could not deliver is sent for it, 5 min after each failure, until it lands", async () => {
  const f = fixture();
  f.launch("tmp-w", T0 - 10 * 60_000);
  f.report("tmp-w", T0 - 9 * 60_000); // an earlier report silences the idle and gone DMs
  const outbox = join(f.root, "workers", "tmp-w", "outbox.jsonl");
  const id = "01KD5M0000000000000000000A";
  const status = (value: string, at: number) =>
    appendJsonl(outbox, { v: 1, type: "status", id, ts: iso(at), status: value, detail: null });
  appendJsonl(outbox, {
    v: 1, type: "message", id, ts: iso(T0), from: "worker:tmp-w", to: "bitzer", kind: "report", thread: id, re: null, hop: 1,
    subject: "Done.", body: "Done. See REPORT.md", attachments: [], expects_reply: false, from_agent_id: null, to_agent_id: null, origin: "bot-dm",
  });
  status("failed", T0);
  const delivered: unknown[] = [];
  let lands = false;
  const n = f.notifier({
    deliver: async (worker, dm) => {
      delivered.push([worker, dm]);
      if (lands) status("started", f.now);
      return lands;
    },
  });
  assert.equal((await n.check()).nextAt, T0 + RETRY_MS);
  assert.equal(delivered.length, 0, "the worker may still retry itself");
  f.now = T0 + RETRY_MS;
  assert.equal((await n.check()).nextAt, T0 + 2 * RETRY_MS);
  assert.deepEqual(delivered, [["tmp-w", { to: "bitzer", id, text: "Done. See REPORT.md" }]]);
  await n.check();
  assert.equal(delivered.length, 1);
  lands = true;
  f.now = T0 + 2 * RETRY_MS;
  await n.check();
  f.now = T0 + 4 * RETRY_MS;
  await n.check();
  assert.equal(delivered.length, 2, "delivered once");
});
