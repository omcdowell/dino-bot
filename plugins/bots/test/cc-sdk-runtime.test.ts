// Bots on Claude Code through the Claude Agent SDK (server/cc/sdk-runtime.ts), and the choice between it and the TUI
// (launch.ts ccRuntimeFor, runtime.ts CcRuntimes). The SDK is played by FakeSdk: what the runtime sends it, and the
// messages Claude Code gives back (command_lifecycle, session_state_changed, result, rate_limit_event).
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
async function until(cond: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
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
function setup(over: { prompt?: () => string; quiet?: () => boolean } = {}) {
  const id = ++n;
  const root = join(TMP, `r${id}`);
  const cwd = join(root, "bot");
  const stateDir = join(root, "state");
  mkdirSync(cwd, { recursive: true });
  const sdk = new FakeSdk();
  const runs: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
  const warnings: string[] = [];
  const rt = new SdkRuntime({
    script: "/mods/start-bot.sh",
    sdk: async () => sdk,
    warn: (t) => warnings.push(t),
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
    const d = rt.delivery(bot);
    const got: CcDeliveryEvent[] = [];
    d.subscribe!((e) => got.push(e));
    assert.equal(await d.state(), "idle");
    assert.deepEqual(await d.prompt("hello there\n\nwith lines", "m1"), { ok: true });
    const q = sdk.last;
    await until(() => q.sent.length === 1);
    assert.deepEqual(q.sent[0]!.message, { role: "user", content: "hello there\n\nwith lines" });
    assert.equal(await d.state(), "working", "sent and not yet taken");
    q.state("running");
    q.start(q.sent[0]!);
    await until(() => got.length === 1);
    assert.deepEqual(got, [{ type: "ack", id: "m1", into: false }]);
    assert.equal(await d.state(), "working");
    // A second message while the turn runs: Claude Code takes it into that turn.
    await d.prompt("also this", "m2");
    await until(() => q.sent.length === 2);
    q.start(q.sent[1]!);
    await until(() => got.length === 2);
    assert.deepEqual(got[1], { type: "ack", id: "m2", into: true });
    q.result();
    q.state("idle");
    await tick(10);
    assert.equal(await d.state(), "idle");
    // Not ours (a background task's notification): no ack, but it starts a turn.
    q.out.push({ type: "command_lifecycle", command_uuid: "other", state: "started" });
    await d.prompt("third", "m3");
    await until(() => q.sent.length === 3);
    q.start(q.sent[2]!);
    await until(() => got.length === 3);
    assert.deepEqual(got[2], { type: "ack", id: "m3", into: true });
    assert.equal(d.selfAck!(), true);
    assert.equal(await d.sessionFile(), null);
    await rt.stop(bot);
    assert.equal(await d.state(), "gone");
    assert.equal((await d.prompt("late", "m4")).ok, false);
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
    await d.prompt("again", "a1");
    await until(() => sdk.last.sent.length === 1);
    sdk.last.start(sdk.last.sent[0]!);
    await until(() => got.length === 1);
    assert.deepEqual(got, [{ type: "ack", id: "a1", into: false }]);
    await rt.stop(bot);
  });

  it("a changed system prompt starts a fresh session once the bot is quiet, never mid-work", async () => {
    let prompt = "v1";
    let quiet = false;
    const { rt, sdk, opts, bot } = setup({ prompt: () => prompt, quiet: () => quiet });
    await rt.ensure(bot, opts);
    const d = rt.delivery(bot);
    prompt = "v2";
    assert.equal(await d.state(), "idle", "busy: kept");
    quiet = true;
    assert.equal(await d.state(), "restarting");
    await until(() => sdk.queries.length === 2 && rt.running(bot));
    assert.equal(sdk.queries[0]!.closed, true);
    assert.match(sdk.last.options.systemPrompt!, /^v2/);
    assert.equal(await d.state(), "idle");
    await rt.stop(bot);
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
    q.state("running");
    q.start(q.sent[0]!);
    await until(() => events.some((ev) => ev.type === "started" && ev.id === "w1"));
    // Held past the ack window: Claude Code still has it queued, so it is not sent again or given up.
    e.enqueue("second", "w2");
    await tick(250);
    assert.equal(q.sent.length, 1, "one at a time");
    assert.equal(events.some((ev) => ev.type === "blocked"), false);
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
