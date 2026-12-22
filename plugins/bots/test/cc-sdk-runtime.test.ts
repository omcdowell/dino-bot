// Bots on Claude Code through the Claude Agent SDK (server/cc/sdk-runtime.ts), and the choice between it and the TUI
// (launch.ts ccRuntimeFor, runtime.ts CcRuntimes). The SDK is played by FakeSdk: what the runtime sends it, and the
// messages Claude Code gives back (command_lifecycle, session_state_changed, result, rate_limit_event).
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { CcEngine, type CcEvent } from "../server/cc/engine";
import type { CcDeliveryEvent } from "../server/cc/deliver";
import { ccRuntimeFor, type CcEnsureOpts } from "../server/cc/launch";
import { CcRuntimes } from "../server/cc/runtime";
import { planOptions, rateLimitOf, SdkRuntime, systemPromptText } from "../server/cc/sdk-runtime";
import type { SdkOptions, SdkUserMessage } from "../server/cc/sdk-types";
import { CcUsageLedger } from "../server/cc/usage";

const TMP = join(import.meta.dirname, "..", ".test-tmp-ccsdk");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const engines: CcEngine[] = [];
after(async () => {
  for (const e of engines) await e.close();
  rmSync(TMP, { recursive: true, force: true });
});
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean | Promise<boolean>, ms = 3000) {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("timed out");
    await tick();
  }
}

/** A pushable async queue (Claude Code's messages out). */
class Channel<T> implements AsyncIterable<T> {
  private q: T[] = [];
  private wake: (() => void) | null = null;
  private ended = false;
  push(m: T) {
    this.q.push(m);
    this.wake?.();
  }
  end() {
    this.ended = true;
    this.wake?.();
  }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      while (this.q.length) yield this.q.shift()!;
      if (this.ended) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }
}

/** One query(): the options it was given, the user messages it read, the messages it gives back. */
class FakeQuery {
  readonly sent: SdkUserMessage[] = [];
  readonly out = new Channel<unknown>();
  interrupted = 0;
  closed = false;
  /** What Claude Code does with an interrupt (default: answers it at once). */
  onInterrupt: (q: FakeQuery) => Promise<void> = async () => {};
  constructor(readonly options: SdkOptions, prompt: AsyncIterable<SdkUserMessage>) {
    void (async () => {
      for await (const m of prompt) this.sent.push(m);
    })();
  }
  [Symbol.asyncIterator]() {
    return this.out[Symbol.asyncIterator]();
  }
  async interrupt() {
    this.interrupted++;
    await this.onInterrupt(this);
  }
  close() {
    this.closed = true;
    this.out.end();
  }
  /** Claude Code took the message (command_lifecycle started). */
  start(m: SdkUserMessage) {
    this.out.push({ type: "command_lifecycle", command_uuid: m.uuid, state: "started" });
  }
  state(state: "running" | "idle" | "requires_action") {
    this.out.push({ type: "system", subtype: "session_state_changed", state });
  }
  result() {
    this.out.push({ type: "result", subtype: "success" });
  }
}

class FakeSdk {
  readonly queries: FakeQuery[] = [];
  query = ({ prompt, options }: { prompt: AsyncIterable<SdkUserMessage>; options: SdkOptions }) => {
    const q = new FakeQuery(options, prompt);
    this.queries.push(q);
    return q;
  };
  get last() {
    return this.queries.at(-1)!;
  }
}

const PLAN_ARGS = ["--model", "haiku", "--effort", "low", "--session-id", "s-1", "--name", "cc-ada", "--settings", "/cc/settings.json", "--setting-sources", "project,local", "--plugin-dir", "/mods/view", "--tools", "Read,Bash", "--strict-mcp-config", "--exclude-dynamic-system-prompt-sections", "--plugin-dir", "/mods/inbox"];

let n = 0;
/** `same`: the folders of the setup before (a daemon restart: a new runtime on the same state). */
function setup(over: { prompt?: () => string; quiet?: () => boolean; same?: boolean; resume?: boolean } & Pick<ConstructorParameters<typeof SdkRuntime>[0], "stopMs" | "processes" | "kill"> = {}) {
  const id = over.same ? n : ++n;
  const root = join(TMP, `r${id}`);
  const cwd = join(root, "bot");
  const stateDir = join(root, "state");
  mkdirSync(cwd, { recursive: true });
  const sdk = new FakeSdk();
  const runs: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
  const warnings: string[] = [];
  const rt = new SdkRuntime({
    script: "/mods/start-bot.sh",
    ...(over.resume === false ? { resume: false } : {}),
    sdk: async () => sdk,
    warn: (t) => warnings.push(t),
    ...(over.stopMs !== undefined ? { stopMs: over.stopMs } : {}),
    ...(over.processes ? { processes: over.processes } : {}),
    ...(over.kill ? { kill: over.kill } : {}),
    run: async (_bin, args, env) => {
      runs.push({ args, env });
      return { code: 0, stdout: `noise\n${JSON.stringify({ plan: { args: PLAN_ARGS, configDir: join(root, "config") } })}\n`, stderr: "" };
    },
  });
  const opts: CcEnsureOpts = {
    cwd,
    stateDir,
    env: { HOME: root, PATH: "/usr/bin", DINOBOT_CLAUDE_BIN: join(root, "bin", "claude"), ANTHROPIC_API_KEY: "never" },
    systemPrompt: over.prompt ?? (() => "You are Ada."),
    quiet: over.quiet ?? (() => true),
  };
  return { rt, sdk, runs, warnings, opts, root, bot: `ada${id}` };
}

/** A CcEngine on the runtime's delivery, as provider.ts opens one per bot; `flushNow` runs the runtime's send step. */
async function withEngine(rt: SdkRuntime, bot: string) {
  const d = rt.delivery(bot);
  const e = Object.assign(await CcEngine.open(bot, join(TMP, `e-${bot}`), { delivery: d, tickMs: 5, ackMs: 50 }), { flushNow: () => d.flush!() });
  engines.push(e);
  const events: CcEvent[] = [];
  e.onEvent((ev) => events.push(ev));
  return { e, events, d };
}
const item = (e: CcEngine, id: string) => e.items.find((i) => i.id === id);
const started = (events: CcEvent[]) => events.flatMap((ev) => (ev.type === "started" && ev.id ? [ev.id] : []));
const merged = (events: CcEvent[]) => events.flatMap((ev) => (ev.type === "merged" ? [ev.id] : []));
const memoryCount = (e: CcEngine, id: string) => e.memory.root.filter((x) => x.receipt === id).length;

describe("cc runtime choice", () => {
  it("sdk by default; .bot.json cc.runtime first, then DINOBOT_CC_RUNTIME", () => {
    const cwd = join(TMP, "choice");
    mkdirSync(cwd, { recursive: true });
    assert.equal(ccRuntimeFor(cwd, {}), "sdk");
    assert.equal(ccRuntimeFor(cwd, { DINOBOT_CC_RUNTIME: "tui" }), "tui");
    assert.equal(ccRuntimeFor(cwd, { DINOBOT_CC_RUNTIME: " TUI " }), "tui");
    assert.equal(ccRuntimeFor(cwd, { DINOBOT_CC_RUNTIME: "nonsense" }), "sdk");
    writeFileSync(join(cwd, ".bot.json"), JSON.stringify({ cc: { runtime: "tui" } }));
    assert.equal(ccRuntimeFor(cwd, {}), "tui");
    writeFileSync(join(cwd, ".bot.json"), JSON.stringify({ cc: { runtime: "sdk" } }));
    assert.equal(ccRuntimeFor(cwd, { DINOBOT_CC_RUNTIME: "tui" }), "sdk");
    writeFileSync(join(cwd, ".bot.json"), "{ not json");
    assert.equal(ccRuntimeFor(cwd, { DINOBOT_CC_RUNTIME: "tui" }), "tui");
  });
});

describe("SDK launch plan", () => {
  it("launch-cc.sh's arguments as SDK options; plugin folders as local plugins; the rest passed on", () => {
    assert.deepEqual(planOptions(PLAN_ARGS), {
      model: "haiku",
      effort: "low",
      sessionId: "s-1",
      settings: "/cc/settings.json",
      settingSources: ["project", "local"],
      tools: ["Read", "Bash"],
      strictMcpConfig: true,
      plugins: [
        { type: "local", path: "/mods/view" },
        { type: "local", path: "/mods/inbox" },
      ],
      extraArgs: { name: "cc-ada", "exclude-dynamic-system-prompt-sections": null },
    });
    assert.throws(() => planOptions(["--model"]), /--model has no value/);
    assert.throws(() => planOptions(["stray"]), /unexpected argument/);
  });

  it("the system prompt as the view mod composes it", () => {
    const at = new Date("2026-12-02T10:00:00Z");
    assert.equal(systemPromptText("", "/w", "linux", at), "");
    assert.equal(systemPromptText("Be Ada.", "/w/ada", "linux", at), "Be Ada.\n\n# Environment\nWorking directory: /w/ada\nPlatform: Linux, shell bash.\nToday's date: 2026-12-02.");
    assert.match(systemPromptText("B", "/w", "darwin", at), /Platform: macOS/);
  });

  it("rate_limit_event windows as the usage ledger keeps them (0-100, ISO), merged by kind", () => {
    assert.deepEqual(rateLimitOf({ rateLimitType: "five_hour", utilization: 0.4237, resetsAt: 1_800_000_000 }), { kind: "five_hour", percentUsed: 42.4, resetsAt: new Date(1_800_000_000_000).toISOString() });
    assert.deepEqual(rateLimitOf({ rateLimitType: "seven_day", utilization: 0 }), { kind: "seven_day", percentUsed: 0 });
    assert.equal(rateLimitOf({ utilization: 0.5 }), null);
    assert.equal(rateLimitOf({ rateLimitType: "five_hour" }), null);
    assert.equal(rateLimitOf(undefined), null);
    const l = new CcUsageLedger(join(TMP, "limits.json"), () => Date.parse("2026-12-02T10:00:00Z"));
    l.limits([{ kind: "five_hour", percentUsed: 10 }]);
    l.limits([{ kind: "seven_day", percentUsed: 3 }]);
    l.limits([{ kind: "five_hour", percentUsed: 12 }]);
    const d = JSON.parse(readFileSync(join(TMP, "limits.json"), "utf8"));
    assert.deepEqual(d.rateLimits, [
      { kind: "seven_day", percentUsed: 3 },
      { kind: "five_hour", percentUsed: 12 },
    ]);
    assert.equal(d.rateLimitsAt, "2026-12-02T10:00:00.000Z");
  });
});

describe("SDK runtime", () => {
  it("starts one streaming session: start-bot.sh's plan, the same claude, config folder, env and prompt; no API key", async () => {
    const { rt, sdk, runs, opts, root, bot } = setup();
    await Promise.all([rt.ensure(bot, opts), rt.ensure(bot, opts)]);
    await rt.ensure(bot, opts);
    assert.equal(sdk.queries.length, 1);
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0]!.args, ["/mods/start-bot.sh"]);
    assert.equal(runs[0]!.env.CC_RUNTIME, "sdk");
    assert.equal(runs[0]!.env.BOT, bot);
    const o = sdk.last.options;
    assert.equal(o.pathToClaudeCodeExecutable, join(root, "bin", "claude"));
    assert.equal(o.model, "haiku");
    assert.equal(o.cwd, opts.cwd);
    assert.equal(o.env!.CLAUDE_CONFIG_DIR, join(root, "config"));
    assert.equal(o.env!.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS, "1");
    assert.equal(o.env!.DINOBOT_CC_RUNTIME, "sdk");
    assert.equal(o.env!.ANTHROPIC_API_KEY, undefined, "the bot uses its Claude login, never an API key");
    assert.match(o.systemPrompt!, /^You are Ada\.\n\n# Environment\nWorking directory: /);
    assert.equal(typeof o.canUseTool, "function");
    assert.ok(readFileSync(join(opts.stateDir, "env.sh"), "utf8").length > 0);
    assert.equal(rt.running(bot), true);
    await rt.stop(bot);
    assert.equal(rt.running(bot), false);
    assert.equal(sdk.last.closed, true);
  });

  it("a message is sent as data with a uuid; its command_lifecycle start is the ack by id; status from Claude Code", async () => {
    const { rt, sdk, opts, bot } = setup();
    await rt.ensure(bot, opts);
    const { e, events, d } = await withEngine(rt, bot);
    assert.equal(d.selfAck!(), true);
    assert.equal(await d.sessionFile(), null);
    assert.equal(await d.state(), "idle");
    e.enqueue("hello there\n\nwith lines", "m1");
    const q = sdk.last;
    await until(() => q.sent.length === 1);
    assert.deepEqual(q.sent[0]!.message, { role: "user", content: "hello there\n\nwith lines" });
    assert.equal(await d.state(), "working", "sent and not yet taken");
    assert.equal(item(e, "m1")?.state, "delivering");
    q.state("running");
    q.start(q.sent[0]!);
    await until(() => started(events).length === 1);
    assert.deepEqual(started(events), ["m1"]);
    assert.equal(item(e, "m1")?.state, "submitted");
    assert.equal(e.turn.running, true);
    // A second message while the turn runs: sent at once; Claude Code takes it into that turn.
    e.enqueue("also this", "m2");
    await until(() => q.sent.length === 2);
    q.start(q.sent[1]!);
    await until(() => merged(events).length === 1);
    assert.deepEqual(merged(events), ["m2"]);
    assert.equal(item(e, "m2")?.folded, true);
    q.result();
    q.state("idle");
    await until(async () => (await d.state()) === "idle");
    await rt.stop(bot);
    assert.equal(await d.state(), "gone");
    assert.equal((await d.prompt("late", "m4")).ok, false);
  });

  it("one at a time: the next waits while one of ours is still queued in Claude Code; a command not ours opens a turn", async () => {
    const { rt, sdk, opts, bot } = setup();
    await rt.ensure(bot, opts);
    const { e, events } = await withEngine(rt, bot);
    const q = sdk.last;
    // A background task's notification, no uuid of ours: a message now goes into its turn.
    q.out.push({ type: "command_lifecycle", command_uuid: "other", state: "started" });
    e.enqueue("first", "o1");
    e.enqueue("second", "o2");
    await until(() => q.sent.length === 1);
    await e.flushNow();
    assert.equal(q.sent.length, 1, "the second waits for the first's start");
    q.start(q.sent[0]!);
    await until(() => merged(events).includes("o1"));
    await until(() => q.sent.length === 2);
    assert.equal(q.sent[1]!.message.content, "second");
    await rt.stop(bot);
  });

  it("a message Claude Code cancels before it runs is undelivered, never sent again", async () => {
    const { rt, sdk, opts, bot } = setup();
    await rt.ensure(bot, opts);
    const { e, events } = await withEngine(rt, bot);
    const q = sdk.last;
    e.enqueue("drop me", "c1");
    await until(() => q.sent.length === 1);
    q.out.push({ type: "command_lifecycle", command_uuid: q.sent[0]!.uuid, state: "cancelled" });
    await until(() => events.some((ev) => ev.type === "undelivered"));
    assert.deepEqual(
      events.flatMap((ev) => (ev.type === "undelivered" ? [ev.id] : [])),
      ["c1"],
    );
    assert.equal(e.known("c1"), null, "out of the inbox: the memory side may send it again");
    assert.equal(started(events).length, 0);
    await e.flushNow();
    assert.equal(q.sent.length, 1);
    await rt.stop(bot);
  });

  it("compaction is a /compact message with no ack; rate limits are passed on", async () => {
    const { rt, sdk, opts, bot } = setup();
    await rt.ensure(bot, opts);
    const d = rt.delivery(bot);
    const got: CcDeliveryEvent[] = [];
    d.subscribe!((e) => got.push(e));
    await d.startCompaction!();
    const q = sdk.last;
    await until(() => q.sent.length === 1);
    assert.equal(q.sent[0]!.message.content, "/compact");
    q.start(q.sent[0]!);
    q.out.push({ type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: 0.25, resetsAt: 1_800_000_000 } });
    await until(() => got.length === 1);
    assert.deepEqual(got, [{ type: "rate-limits", rateLimits: [{ kind: "five_hour", percentUsed: 25, resetsAt: new Date(1_800_000_000_000).toISOString() }] }]);
    await rt.stop(bot);
  });

  it("a tool call outside the allow list asks the owner: blocked until answered; a stop denies it", async () => {
    const { rt, sdk, opts, bot } = setup();
    await rt.ensure(bot, opts);
    const d = rt.delivery(bot);
    const got: CcDeliveryEvent[] = [];
    d.subscribe!((e) => got.push(e));
    const ask = sdk.last.options.canUseTool!;
    const ac = new AbortController();
    const answer = ask("Write", { file_path: "/x" }, { signal: ac.signal, toolUseID: "t1", title: "Write /x" });
    assert.deepEqual(got, [{ type: "permission", id: "t1", tool: "Write", input: { file_path: "/x" }, title: "Write /x" }]);
    assert.equal(await d.state(), "blocked");
    assert.equal(rt.answer(bot, "nope", { behavior: "allow" }), false);
    assert.equal(rt.answer(bot, "t1", { behavior: "allow" }), true);
    assert.deepEqual(await answer, { behavior: "allow" });
    assert.deepEqual(got[1], { type: "permission-done", id: "t1" });
    assert.equal(rt.answer(bot, "t1", { behavior: "allow" }), false, "answered once");
    const denied = ask("Write", {}, { signal: ac.signal, toolUseID: "t2" });
    assert.equal(rt.answer(bot, "t2", { behavior: "deny" }), true);
    assert.deepEqual(await denied, { behavior: "deny", message: "The owner denied this." });
    const stopped = ask("Bash", {}, { signal: ac.signal, toolUseID: "t3" });
    ac.abort();
    assert.deepEqual(await stopped, { behavior: "deny", message: "The turn was stopped." });
    assert.equal(await d.state(), "working", "answered: the turn goes on");
    sdk.last.state("idle");
    await tick();
    assert.equal(await d.state(), "idle");
    await rt.stop(bot);
  });

  /** A turn running a tool: the message taken, Claude Code working. */
  async function runningTurn(rt: SdkRuntime, sdk: FakeSdk, bot: string) {
    const { e, events } = await withEngine(rt, bot);
    e.enqueue("run the long command", "m1");
    const q = sdk.last;
    await until(() => q.sent.length === 1);
    q.state("running");
    q.start(q.sent[0]!);
    // Taken: the runtime counts the turn as running.
    await until(() => started(events).includes("m1"));
    return q;
  }
  // This bot's Claude Code (its settings file on the command line) with a tool's shell and its child; another bot's.
  const tree = () => [
    { pid: 900, ppid: process.pid, args: "claude --output-format stream-json --settings /cc/settings.json" },
    { pid: 901, ppid: 900, args: "bash -c sleep 900" },
    { pid: 902, ppid: 901, args: "sleep 900" },
    { pid: 910, ppid: process.pid, args: "claude --settings /other/settings.json" },
    { pid: 911, ppid: 910, args: "sleep 900" },
  ];

  it("a stop: Claude Code's interrupt, and once its turn ends nothing more", async () => {
    const killed: number[] = [];
    const { rt, sdk, opts, bot } = setup({ stopMs: 50, processes: async () => tree(), kill: (pid) => void killed.push(pid) });
    await rt.ensure(bot, opts);
    const q = await runningTurn(rt, sdk, bot);
    q.onInterrupt = async (fq) => fq.result();
    await rt.interrupt(bot);
    assert.equal(q.interrupted, 1);
    assert.deepEqual(killed, []);
    assert.equal(rt.running(bot), true);
    await rt.stop(bot);
  });

  it("a stop Claude Code does not act on ends its session: Claude Code is killed, then the running tool's processes", async () => {
    const killed: number[] = [];
    const notes: string[] = [];
    const { rt, sdk, opts, bot, warnings } = setup({ stopMs: 30, processes: async () => tree(), kill: (pid) => void killed.push(pid) });
    const o = { ...opts, note: (t: string) => void notes.push(t) };
    await rt.ensure(bot, o);
    const q = await runningTurn(rt, sdk, bot);
    q.onInterrupt = () => new Promise(() => {});
    await rt.interrupt(bot);
    assert.deepEqual(killed, [900, 901, 902], "this bot's Claude Code first (it must not see its tool fail and go on), then its tool's processes; never another bot's");
    assert.equal(q.closed, true, "Claude Code's session ended");
    assert.equal(rt.running(bot), false);
    assert.ok(warnings.some((w) => /killed 2 tool process/.test(w)));
    assert.ok(notes.some((t) => /the next message resumes it/.test(t)));
  });

  it("a stop through a `claude` shim kills the real Claude Code and its tool processes", async () => {
    const killed: number[] = [];
    // The shim (900) started the real CLI (905) with the same arguments; the tool runs under the CLI.
    const shimmed = () => [
      { pid: 900, ppid: process.pid, args: "node /bin/claude-shim --settings /cc/settings.json" },
      { pid: 905, ppid: 900, args: "claude --settings /cc/settings.json" },
      { pid: 901, ppid: 905, args: "bash -c sleep 900" },
      { pid: 902, ppid: 901, args: "sleep 900" },
    ];
    const { rt, sdk, opts, bot } = setup({ stopMs: 30, processes: async () => shimmed(), kill: (pid) => void killed.push(pid) });
    await rt.ensure(bot, opts);
    const q = await runningTurn(rt, sdk, bot);
    q.onInterrupt = () => new Promise(() => {});
    await rt.interrupt(bot);
    assert.deepEqual(killed, [905, 901, 902]);
    assert.equal(q.closed, true);
  });

  it("a stop with no turn end at all ends the session; the next message starts a new query", async () => {
    const notes: string[] = [];
    const { rt, sdk, opts, bot } = setup({ stopMs: 20, processes: async () => [], kill: () => {} });
    const o = { ...opts, note: (t: string) => void notes.push(t) };
    await rt.ensure(bot, o);
    const q = await runningTurn(rt, sdk, bot);
    q.onInterrupt = () => new Promise(() => {});
    await rt.interrupt(bot);
    assert.equal(q.closed, true, "Claude Code's session ended");
    assert.equal(rt.running(bot), false);
    assert.ok(notes.some((t) => /the next message resumes it/.test(t)));
    assert.equal(await rt.delivery(bot).state(), "gone");
    await rt.ensure(bot, o);
    assert.equal(sdk.queries.length, 2);
    await rt.stop(bot);
  });

  it("a session that ends is gone and starts again on ensure; the engine's listeners follow it", async () => {
    const { rt, sdk, opts, bot, warnings } = setup();
    await rt.ensure(bot, opts);
    const d = rt.delivery(bot);
    const got: CcDeliveryEvent[] = [];
    d.subscribe!((e) => got.push(e));
    sdk.last.out.end();
    await until(() => !rt.running(bot));
    assert.equal(await d.state(), "gone");
    assert.match(warnings.join("\n"), /session ended/);
    await rt.ensure(bot, opts);
    assert.equal(sdk.queries.length, 2);
    sdk.last.out.push({ type: "rate_limit_event", rate_limit_info: { rateLimitType: "five_hour", utilization: 0.1 } });
    await until(() => got.length === 1);
    assert.equal(got[0]!.type, "rate-limits");
    await rt.stop(bot);
  });

  it("a process that dies: what it was sent and never took goes to the next one once; a turn it ran is logged unanswered", async () => {
    const { rt, sdk, opts, bot } = setup();
    await rt.ensure(bot, opts);
    const { e, events } = await withEngine(rt, bot);
    const q = sdk.last;
    e.enqueue("running when it died", "d1");
    await until(() => q.sent.length === 1);
    q.state("running");
    q.start(q.sent[0]!);
    await until(() => started(events).includes("d1"));
    e.enqueue("sent, never taken", "d2");
    await until(() => q.sent.length === 2);
    q.out.end();
    await until(() => events.some((ev) => ev.type === "session" && ev.restarted));
    assert.equal(e.known("d1"), "done", "its turn died: logged unanswered, never sent again");
    assert.equal(item(e, "d2")?.state, "queued");
    assert.equal(memoryCount(e, "d1"), 1);
    await rt.ensure(bot, opts);
    const next = sdk.last;
    await until(() => next.sent.length === 1);
    assert.equal(next.sent[0]!.message.content, "sent, never taken");
    next.start(next.sent[0]!);
    await until(() => started(events).includes("d2"));
    assert.equal(q.sent.length + next.sent.length, 3, "d2 twice in all: once to the dead process, once to the new one");
    await rt.stop(bot);
  });

  it("a new process's /hello keeps what the live one was sent: nothing goes twice", async () => {
    const { rt, sdk, opts, bot } = setup();
    await rt.ensure(bot, opts);
    const { e, events } = await withEngine(rt, bot);
    const q = sdk.last;
    e.enqueue("in flight", "h1");
    await until(() => q.sent.length === 1);
    // The process's inbox mod says hello (session.start) after the message went.
    await e.handle("POST", "/hello", new URLSearchParams(), {});
    assert.equal(item(e, "h1")?.state, "delivering");
    await e.flushNow();
    assert.equal(q.sent.length, 1);
    q.start(q.sent[0]!);
    await until(() => started(events).includes("h1"));
    await rt.stop(bot);
  });

  it("a folded message is logged once: by the turn's compaction when it carries it, else right after it", async () => {
    const { rt, sdk, opts, bot } = setup();
    await rt.ensure(bot, opts);
    const { e, events } = await withEngine(rt, bot);
    const q = sdk.last;
    const turn = async (first: string, extra: string, carried: boolean) => {
      e.enqueue(first, `${first}-id`);
      await until(() => q.sent.some((m) => m.message.content === first));
      q.state("running");
      q.start(q.sent.find((m) => m.message.content === first)!);
      await e.handle("POST", "/turn", new URLSearchParams(), { running: true, typed: true, into: false, text: first, origin: "sdk" });
      e.enqueue(extra, `${extra}-id`);
      await until(() => q.sent.some((m) => m.message.content === extra));
      q.start(q.sent.find((m) => m.message.content === extra)!);
      await until(() => merged(events).includes(`${extra}-id`));
      await e.handle("POST", "/turn", new URLSearchParams(), { running: false, answered: true, reason: "answer" });
      q.result();
      await until(() => q.sent.at(-1)!.message.content === "/compact");
      q.start(q.sent.at(-1)!);
      const messages = [{ kind: "user", text: first }, ...(carried ? [{ kind: "user", text: extra }] : []), { kind: "talk", text: "answered both" }];
      await e.handle("POST", "/append", new URLSearchParams(), { messages });
      q.result();
      q.state("idle");
    };
    await turn("alpha", "beta", true);
    assert.equal(memoryCount(e, "beta-id"), 1, "carried by the compaction: once");
    await turn("gamma", "delta", false);
    assert.equal(memoryCount(e, "delta-id"), 1, "not carried: logged after the turn, once");
    assert.equal(e.known("delta-id"), "done");
    assert.equal(e.items.length, 0);
    await rt.stop(bot);
  });

  it("a folded message is logged where Claude Code took it: after the result of the call it came in at, not after the turn", async () => {
    const { rt, sdk, opts, bot } = setup();
    await rt.ensure(bot, opts);
    const { e, events } = await withEngine(rt, bot);
    const q = sdk.last;
    e.enqueue("five steps", "long-id");
    await until(() => q.sent.length === 1);
    q.state("running");
    q.start(q.sent[0]!);
    await e.handle("POST", "/turn", new URLSearchParams(), { running: true, typed: true, into: false, text: "five steps", origin: "sdk" });
    // Step 1's call runs; the steer is sent meanwhile and Claude Code takes it in at that call's end.
    q.out.push({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "step 1" } }] } });
    e.enqueue("say HERON", "steer-id");
    await until(() => q.sent.length === 2);
    q.start(q.sent[1]!);
    await until(() => merged(events).includes("steer-id"));
    q.out.push({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu2", name: "Bash", input: { command: "step 2" } }] } });
    await e.handle("POST", "/turn", new URLSearchParams(), { running: false, answered: true, reason: "answer" });
    q.result();
    await until(() => q.sent.at(-1)!.message.content === "/compact");
    q.start(q.sent.at(-1)!);
    // Claude Code's compaction leaves the folded message out (a system reminder in the tool result).
    const messages = [
      { kind: "user", text: "five steps" },
      { kind: "tool", text: "Bash step 1", name: "Bash", input: { command: "step 1" }, call: "tu1" },
      { kind: "echo", text: "Bash: 1", name: "Bash", call: "tu1", result: "1" },
      { kind: "talk", text: "done 1 HERON" },
      { kind: "tool", text: "Bash step 2", name: "Bash", input: { command: "step 2" }, call: "tu2" },
      { kind: "echo", text: "Bash: 2", name: "Bash", call: "tu2", result: "2" },
      { kind: "talk", text: "ALL DONE" },
    ];
    await e.handle("POST", "/append", new URLSearchParams(), { messages });
    q.result();
    q.state("idle");
    const log = e.memory.root.map((x) => `${x.kind}:${x.text}`);
    assert.deepEqual(log, ["user:five steps", "tool:Bash step 1", "echo:Bash: 1", "user:say HERON", "talk:done 1 HERON", "tool:Bash step 2", "echo:Bash: 2", "talk:ALL DONE"]);
    assert.equal(memoryCount(e, "steer-id"), 1);
    assert.equal(e.items.length, 0);
    await rt.stop(bot);
  });

  it("no /compact while one of ours waits in Claude Code: it runs first, the compaction after its turn", async () => {
    const { rt, sdk, opts, bot } = setup();
    await rt.ensure(bot, opts);
    const { e } = await withEngine(rt, bot);
    const q = sdk.last;
    e.enqueue("late in the turn", "k1");
    await until(() => q.sent.length === 1);
    await rt.delivery(bot).startCompaction!();
    assert.deepEqual(
      q.sent.map((m) => m.message.content),
      ["late in the turn"],
    );
    await rt.stop(bot);
  });

  it("a changed system prompt starts a fresh session once the bot is quiet, never mid-work; the waiting message goes to it", async () => {
    let prompt = "v1";
    let quiet = false;
    const { rt, sdk, opts, bot } = setup({ prompt: () => prompt, quiet: () => quiet });
    await rt.ensure(bot, opts);
    const { e } = await withEngine(rt, bot);
    prompt = "v2";
    e.enqueue("busy one", "p1");
    await until(() => sdk.last.sent.length === 1);
    assert.equal(sdk.queries.length, 1, "busy: kept");
    sdk.last.start(sdk.last.sent[0]!);
    await until(() => item(e, "p1")?.state === "submitted");
    // Its turn ends and is logged (the compaction), so the bot is quiet again.
    await e.handle("POST", "/turn", new URLSearchParams(), { running: false, answered: true, reason: "answer" });
    sdk.last.result();
    await until(() => sdk.last.sent.at(-1)!.message.content === "/compact");
    sdk.last.start(sdk.last.sent.at(-1)!);
    await e.handle("POST", "/append", new URLSearchParams(), { messages: [{ kind: "user", text: "busy one" }] });
    sdk.last.result();
    sdk.last.state("idle");
    quiet = true;
    e.enqueue("fresh one", "p2");
    await until(() => sdk.queries.length === 2 && sdk.last.sent.length === 1);
    assert.equal(sdk.queries[0]!.closed, true);
    assert.match(sdk.last.options.systemPrompt!, /^v2/);
    assert.equal(sdk.last.sent[0]!.message.content, "fresh one");
    await rt.stop(bot);
  });

  it("resume: a session id is kept; the next process resumes it with the same prompt and config, else starts fresh", async () => {
    let prompt = "v1";
    const { rt, sdk, opts, bot } = setup({ prompt: () => prompt });
    await rt.ensure(bot, opts);
    const file = join(opts.stateDir, "sdk-session.json");
    assert.equal(sdk.last.options.sessionId, "s-1", "a fresh session: the plan's id");
    assert.equal(sdk.last.options.resume, undefined);
    sdk.last.out.push({ type: "system", subtype: "init", session_id: "abc-1" });
    await until(() => existsSync(file));
    assert.equal(JSON.parse(readFileSync(file, "utf8")).id, "abc-1");
    assert.equal((statSync(file).mode & 0o777).toString(8), "600");
    // The daemon restarts: a new runtime, the same state folder.
    await rt.stop(bot);
    const again = setup({ prompt: () => prompt, same: true });
    await again.rt.ensure(bot, opts);
    const o = again.sdk.last.options;
    assert.equal(o.resume, "abc-1");
    assert.equal(o.sessionId, undefined, "a resume takes no new id");
    assert.equal(o.env!.DINOBOT_CC_RESUMED, "1", "the view mod does not put the view in front again");
    // Claude Code could not resume it (it ends before its init): forgotten, the next start is fresh.
    again.sdk.last.out.end();
    await until(() => !existsSync(file));
    await again.rt.ensure(bot, opts);
    assert.equal(again.sdk.last.options.resume, undefined);
    assert.equal(again.sdk.last.options.env!.DINOBOT_CC_RESUMED, undefined);
    // A changed system prompt (a new day's date, a skill added): fresh, never the old one's conversation.
    again.sdk.last.out.push({ type: "system", subtype: "init", session_id: "abc-2" });
    await until(() => existsSync(file));
    await again.rt.stop(bot);
    prompt = "v2";
    const third = setup({ prompt: () => prompt, same: true });
    await third.rt.ensure(bot, opts);
    assert.equal(third.sdk.last.options.resume, undefined);
    await third.rt.stop(bot);
    // resume: false (the deps' switch): never.
    prompt = "v1";
    const off = setup({ prompt: () => prompt, same: true, resume: false });
    await off.rt.ensure(bot, opts);
    assert.equal(off.sdk.last.options.resume, undefined);
    await off.rt.stop(bot);
  });
});

describe("SDK runtime with the engine", () => {
  it("acks by delivery id; a message Claude Code has queued is never sent again, given up or taken as blocked", async () => {
    const { rt, sdk, opts, bot } = setup();
    await rt.ensure(bot, opts);
    const e = await CcEngine.open(bot, join(TMP, `e-${bot}`), { delivery: rt.delivery(bot), tickMs: 5, ackMs: 100 });
    engines.push(e);
    const events: CcEvent[] = [];
    e.onEvent((ev) => events.push(ev));
    const q = sdk.last;
    e.enqueue("first", "w1");
    await until(() => q.sent.length === 1);
    // Held past the ack window: Claude Code still has it queued, so it is not sent again or given up.
    const deadline = Date.now() + 250;
    await until(() => Date.now() > deadline);
    assert.equal(q.sent.length, 1);
    assert.equal(events.some((ev) => ev.type === "blocked" || ev.type === "undelivered"), false);
    q.state("running");
    q.start(q.sent[0]!);
    await until(() => events.some((ev) => ev.type === "started" && ev.id === "w1"));
    await rt.stop(bot);
  });
});

describe("runtime router", () => {
  type Call = string;
  function fakes() {
    const calls: Call[] = [];
    let retireOk = true;
    let sdkRunning = false;
    const del = (name: string) => ({
      state: async () => (calls.push(`${name}.state`), "idle" as const),
      prompt: async () => (calls.push(`${name}.prompt`), { ok: true as const }),
      clear: async () => {},
      sessionFile: async () => null,
      subscribe: () => () => {},
      startCompaction: async () => void calls.push(`${name}.compact`),
    });
    const tui = {
      ensure: async () => void calls.push("tui.ensure"),
      interrupt: async () => void calls.push("tui.interrupt"),
      delivery: () => del("tui"),
      retire: async () => (calls.push("tui.retire"), retireOk),
    };
    const sdk = {
      ensure: async () => {
        calls.push("sdk.ensure");
        sdkRunning = true;
      },
      interrupt: async () => void calls.push("sdk.interrupt"),
      delivery: () => del("sdk"),
      answer: () => (calls.push("sdk.answer"), true),
      running: () => sdkRunning,
      stop: async () => {
        calls.push("sdk.stop");
        sdkRunning = false;
      },
    };
    return { calls, tui, sdk, setRetire: (v: boolean) => (retireOk = v) };
  }
  const base = (quiet = true): CcEnsureOpts => ({ cwd: "/none", stateDir: "/none", env: {}, quiet: () => quiet });

  it("sdk: a TUI still running is retired first; while it is busy the TUI keeps the bot", async () => {
    const f = fakes();
    let want: "sdk" | "tui" = "sdk";
    const r = new CcRuntimes(f.tui as never, f.sdk as never, () => want);
    const d = r.delivery("b");
    f.setRetire(false);
    await r.ensure("b", base());
    assert.deepEqual(f.calls, ["tui.retire", "tui.ensure"]);
    assert.equal(r.runtimeOf("b"), "tui");
    assert.equal(d.selfAck!(), false);
    await d.startCompaction!();
    assert.equal(f.calls.includes("tui.compact"), false, "the TUI's trigger mod compacts");
    f.setRetire(true);
    f.calls.length = 0;
    await r.ensure("b", base());
    await r.ensure("b", base());
    assert.deepEqual(f.calls, ["tui.retire", "sdk.ensure", "sdk.ensure"], "retired once");
    assert.equal(d.selfAck!(), true);
    await d.prompt("x", "1");
    await d.startCompaction!();
    await r.interrupt("b");
    assert.deepEqual(f.calls.slice(3), ["sdk.prompt", "sdk.compact", "sdk.interrupt"]);
    // Rolled back with no restart (.bot.json edited): the SDK session ends once quiet, then the TUI.
    want = "tui";
    f.calls.length = 0;
    await r.ensure("b", base(false));
    assert.deepEqual(f.calls, [], "busy: the SDK keeps it");
    assert.equal(r.runtimeOf("b"), "sdk");
    await r.ensure("b", base(true));
    assert.deepEqual(f.calls, ["sdk.stop", "tui.ensure"]);
    assert.equal(r.runtimeOf("b"), "tui");
  });
});

describe("idle-stop on the SDK runtime (J10)", () => {
  /** One whole turn as Claude Code and its mods report it: taken, answered, compacted, idle. */
  async function fullTurn(e: CcEngine, sdk: FakeSdk, text: string, answer: string, state: () => Promise<string>) {
    const q = sdk.last;
    await until(() => q.sent.some((m) => m.message.content === text));
    q.state("running");
    q.start(q.sent.find((m) => m.message.content === text)!);
    // Taken (Claude Code's command_lifecycle read): only then does the turn's end start the compaction.
    await until(() => e.items.some((i) => i.text === text && i.state === "submitted"));
    await e.handle("POST", "/turn", new URLSearchParams(), { running: true, typed: true, into: false, text, origin: "sdk" });
    await e.handle("POST", "/turn", new URLSearchParams(), { running: false, answered: true, reason: "answer" });
    q.result();
    await until(() => q.sent.at(-1)!.message.content === "/compact");
    q.start(q.sent.at(-1)!);
    await e.handle("POST", "/append", new URLSearchParams(), { messages: [{ kind: "user", text }, { kind: "talk", text: answer }] });
    q.result();
    q.state("idle");
    await until(() => e.quiet() && e.items.length === 0);
    // Claude Code's idle frame read (the session's own state, which the idle-stop asks).
    await until(async () => (await state()) === "idle");
  }
  const cliOnly = () => [{ pid: 900, ppid: process.pid, args: "claude --output-format stream-json --settings /cc/settings.json" }];
  const withTask = () => [...cliOnly(), { pid: 901, ppid: 900, args: "bash -c npm run build" }];
  const tuiFake = { ensure: async () => {}, interrupt: async () => {}, delivery: () => ({}) as never, retire: async () => true, parkTab: async () => true };

  async function j10(processes: () => Promise<Array<{ pid: number; ppid: number; args: string }>>) {
    const { rt, sdk, opts, bot } = setup({ processes });
    const notes: string[] = [];
    const runtimes = new CcRuntimes(tuiFake, rt, () => "sdk");
    const o = { ...opts, note: (t: string) => void notes.push(t) };
    await runtimes.ensure(bot, o);
    const e = await CcEngine.open(bot, join(TMP, `e-${bot}`), { delivery: runtimes.delivery(bot), tickMs: 5, ackMs: 100 });
    engines.push(e);
    const { ccSession, CC_SDK_CAPS } = await import("../server/engine/cc");
    const session = ccSession(bot, e, runtimes, CC_SDK_CAPS);
    const events: Array<{ type: string }> = [];
    session.on((ev) => events.push(ev));
    sdk.last.out.push({ type: "system", subtype: "init", session_id: "abc-1" });
    await until(() => existsSync(join(opts.stateDir, "sdk-session.json")));
    return { rt, sdk, bot, e, session, events, notes, runtimes };
  }

  it("an idle bot's Claude Code stops with nothing shown; the next message resumes its session with history and inbox intact", async () => {
    const { rt, sdk, bot, e, session, events, notes } = await j10(async () => cliOnly());
    const sent = session.send({ id: "h1", parts: [{ type: "text", text: "hello" }] });
    await fullTurn(e, sdk, "hello", "hi there", () => rt.delivery(bot).state());
    assert.equal((await sent).accepted, "turn");
    const remembered = memoryCount(e, "h1");
    assert.equal(remembered, 1);
    const first = sdk.last;
    const before = events.length;
    assert.equal(await session.park!(), true);
    assert.equal(first.closed, true, "Claude Code's process ended");
    assert.equal(rt.running(bot), false);
    assert.equal(events.length, before, "no event: nothing changes in the app");
    assert.match(notes.join("\n"), /idle; its Claude Code process stops/);
    await tick(30);
    assert.equal(sdk.queries.length, 1, "nothing starts it again by itself");
    // The next message: Claude Code starts again on the same session; the message goes to it.
    const again = session.send({ id: "h2", parts: [{ type: "text", text: "are you there?" }] });
    await until(() => sdk.queries.length === 2);
    assert.equal(sdk.last.options.resume, "abc-1", "the same Claude Code session, resumed");
    assert.equal(sdk.last.options.env!.DINOBOT_CC_RESUMED, "1");
    await fullTurn(e, sdk, "are you there?", "yes", () => rt.delivery(bot).state());
    assert.equal((await again).accepted, "turn");
    assert.equal(memoryCount(e, "h1"), 1, "the history is intact");
    assert.equal(memoryCount(e, "h2"), 1);
    assert.equal(events.some((ev) => ev.type === "session"), false, "no restart is reported");
    await rt.stop(bot);
  });

  it("never mid-work: a turn running, a message queued, or a background task under Claude Code keeps it", async () => {
    const busy = await j10(async () => cliOnly());
    const sent = busy.session.send({ id: "b1", parts: [{ type: "text", text: "work" }] });
    await until(() => busy.sdk.last.sent.length === 1);
    assert.equal(await busy.session.park!(), false, "a message sent and not yet taken");
    assert.equal(await busy.rt.park(busy.bot), false, "the runtime says so too");
    await fullTurn(busy.e, busy.sdk, "work", "done", () => busy.rt.delivery(busy.bot).state());
    await sent;
    assert.equal(await busy.session.park!(), true);
    const task = await j10(async () => withTask());
    assert.equal(await task.session.park!(), false, "a background task's process runs under Claude Code");
    assert.equal(task.rt.running(task.bot), true);
    await task.rt.stop(task.bot);
  });

  it("a message that comes while the process stops starts it again at once", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { sdk, bot, e, session, rt } = await j10(async () => {
      await gate;
      return cliOnly();
    });
    const parking = session.park!();
    await tick(10);
    const late = session.send({ id: "l1", parts: [{ type: "text", text: "late" }] });
    release();
    assert.equal(await parking, false, "busy: a message is queued");
    await until(() => sdk.queries.length >= 1 && sdk.last.sent.some((m) => m.message.content === "late"));
    await fullTurn(e, sdk, "late", "ok", () => rt.delivery(bot).state());
    assert.equal((await late).accepted, "turn");
    await rt.stop(bot);
  });
});

describe("close (the plugin stops)", () => {
  it("ends the SDK sessions, leaves every TUI alone, and starts neither afterwards", async () => {
    const { rt, sdk, opts, bot } = setup({ processes: async () => [] });
    const calls: string[] = [];
    const tui = {
      ensure: async (b: string) => void calls.push(`ensure ${b}`),
      interrupt: async (b: string) => void calls.push(`interrupt ${b}`),
      delivery: () => ({}) as never,
      retire: async (b: string) => !!calls.push(`retire ${b}`),
      parkTab: async (b: string) => !!calls.push(`park ${b}`),
    };
    const both = new CcRuntimes(tui, rt, (_cwd, env) => (env.RUN === "tui" ? "tui" : "sdk"));
    await both.ensure(bot, opts);
    await both.ensure("term", { ...opts, env: { ...opts.env, RUN: "tui" } });
    calls.length = 0;
    await both.close();
    assert.equal(sdk.last.closed, true);
    await both.wake(bot);
    await both.wake("term");
    await both.ensure("new", opts);
    assert.deepEqual(calls, [], "no TUI is closed, parked or started");
    assert.equal(sdk.queries.length, 1, "no session is started");
  });

  it("only the processes there at its start are signalled: the next instance's look the same", async () => {
    // Claude Code ignores everything; the next instance's (same parent, same settings file) shows up meanwhile.
    const old = { pid: 900001, ppid: process.pid, args: "claude --settings /cc/settings.json" };
    const tool = { pid: 900002, ppid: old.pid, args: "sleep 300" };
    const next = { pid: 900003, ppid: process.pid, args: old.args };
    const other = { pid: 900004, ppid: process.pid, args: "claude --settings /someone/else.json" };
    let looks = 0;
    const signals: string[] = [];
    const { rt, opts, bot } = setup({ processes: async () => (looks++ ? [old, tool, next, other] : [old, tool, other]), kill: (pid, s) => void signals.push(`${s} ${pid}`) });
    await rt.ensure(bot, opts);
    await rt.close();
    assert.deepEqual(signals, ["SIGTERM 900001", "SIGTERM 900002", "SIGKILL 900001", "SIGKILL 900002"]);
  });
});
