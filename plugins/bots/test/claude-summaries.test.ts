/**
 * CS1: a Claude compactor runs on Claude Code whatever the bot's engine, on the exact model the profile names.
 *
 * - Antigravity (automatic, or compactorRunner pi with a Claude model): Claude Code, then agy's own Claude, then agy's
 *   summary model with one notice. "engine" stays agy's own.
 * - pi: the daemon answers pi-optchat on a Unix socket (server/cc/claude-helper.ts; optchat/test/claude-summaries.test.ts
 *   is the other end).
 * - The cache: the view goes as its own block with the cache mark, and the first call on a view goes ahead of the others.
 */
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { hostClaudeCode } from "pi-optchat/api";
import { AgyHost, type AgyEngineOptions } from "../server/agy/engine";
import { parseAgyModels } from "../server/agy/cli";
import { sdkClaudeComplete, type ClaudeCompleteRequest } from "../server/cc/claude-complete";
import { ClaudeHelper, helperSocketPath } from "../server/cc/claude-helper";
import { claudeCodeRoute } from "../server/cc/claude-route";
import type { ClaudeSdk, SdkOptions } from "../server/cc/sdk-types";
import { CodexHost, type CodexEngineOptions } from "../server/codex/engine";
import { parseCodexModels } from "../server/codex/models";
import { createCodexSession } from "../server/codex/session";
import type { EngineUsage } from "../server/engine/contract";
import { acpSession } from "../server/engine/acp/session";
import { BotFiles } from "../server/manage";
import { runnerNote, runnerPreview, selfClaudeNote } from "../shared/compactor";
import { menuEngine, summariesInfo } from "../shared/engine-menu";
import { FakeAgent, TEST_TIMEOUTS } from "./acp-fake-agent";
import { FakeCodexServer } from "./codex-fake-server";

const TMP = join(import.meta.dirname, "..", ".test-tmp-cs1");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const cleanup: Array<() => unknown> = [];
after(async () => {
  for (const c of cleanup.reverse()) await Promise.resolve(c()).catch(() => {});
  rmSync(TMP, { recursive: true, force: true });
});
let seq = 0;
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

const SONNET = { provider: "anthropic", model: "claude-sonnet-5-6", thinking: "medium" as const };
const SOL = { provider: "openai-codex", model: "gpt-6.1-sol", thinking: "low" as const };
const LIST = "gemini-4-hydrogen-low\tGemini Hydrogen (Low)\nclaude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)\n";
const NO_CLAUDE_LIST = "gemini-4-hydrogen-low\tGemini Hydrogen (Low)\n";
const source = "a long message that needs a summary ".repeat(20);
const view = `<chat>\n${Array.from({ length: 12 }, (_, k) => `${k}+1|user: remembered line ${k}`).join("\n")}\n</chat>`;
const claudeAnswer = { text: "claude summary", usage: { input_tokens: 30, output_tokens: 5, cache_read_input_tokens: 7 }, costUsd: 0.002, model: "claude-sonnet-5-6" };

async function agy(config: Record<string, unknown>, extra: AgyEngineOptions = {}) {
  const agent = await new FakeAgent().listen();
  cleanup.push(() => agent.close());
  const root = join(TMP, `agy${++seq}`);
  const profile = join(root, "p");
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, "config.json"), JSON.stringify(config));
  const host = new AgyHost(join(root, "agy"));
  cleanup.push(() => host.close());
  const claudeCalls: ClaudeCompleteRequest[] = [];
  const prints: string[] = [];
  const pis: string[] = [];
  const warnings: string[] = [];
  const e = await host.engine("kit", profile, {
    env: { ...process.env, DINOBOT_USER: "Owner", DINOBOT_AGY_ASK_PERMISSIONS: "" },
    botDir: join(root, "bot"),
    catalogue: () => parseAgyModels(LIST),
    acp: (o) => acpSession({ ...o, ...agent.sessionOptions(), timeouts: TEST_TIMEOUTS }),
    warn: (s) => warnings.push(s),
    pi: async (req) => (pis.push(`${req.provider}/${req.model}`), { text: "pi summary", model: req.model }),
    print: async (o) => (prints.push(o.model ?? ""), { text: "agy summary", result: { status: "SUCCESS", response: "agy summary", usage: { input_tokens: 10, output_tokens: 2 } } }),
    claudeComplete: async (req) => (claudeCalls.push(req), claudeAnswer),
    ...extra,
  });
  e.setRun({ model: "gemini-4-neon", effort: "medium" });
  const counted: EngineUsage[] = [];
  e.session.on((x) => void (x.type === "usage" && x.usage.kind === "compaction" && counted.push(x.usage)));
  const summarise = () => e.compress({ context: view, source, merge: false }, new AbortController().signal);
  return { e, claudeCalls, prints, pis, warnings, counted, profile, root, summarise };
}

describe("Antigravity bot with Claude Code on the computer", () => {
  for (const [what, config] of [
    ["the bot's own Sonnet (automatic)", { compactor: SONNET }],
    ["compactorRunner pi", { compactor: SONNET, compactorRunner: "pi" }],
  ] as const) {
    it(`${what}: Claude Code, on the exact model named; no agy -p, no pi`, async () => {
      const b = await agy(config);
      assert.equal(await b.summarise(), "claude summary");
      const c = b.claudeCalls[0]!;
      assert.deepEqual([c.model, c.effort, c.botDir, c.cwd], ["claude-sonnet-5-6", "medium", join(b.root, "bot"), join(b.profile, "claude-summaries")]);
      assert.deepEqual([b.prints, b.pis, b.warnings], [[], [], []]);
      assert.deepEqual(b.counted.map((u) => [u.engine, u.model, u.costUsd]), [["Claude Code", "claude-sonnet-5-6", 0.002]]);
      assert.equal(b.e.compactorStatus().model, "claude-sonnet-5-6 (Claude Code)");
    });
  }

  for (const [what, error] of [
    ["signed out", "Not logged in · Please run /login"],
    ["over its limit", "You've hit your limit · resets 3pm"],
    ["without the model, or its alias", "There's an issue with the selected model (claude-sonnet-5-6). It may not exist"],
  ] as const) {
    it(`Claude Code ${what}: agy's own Claude, no notice, one failed call per rest; the status names what runs`, async () => {
      let calls = 0;
      const b = await agy({ compactor: SONNET }, { claudeComplete: async () => (calls++, Promise.reject(new Error(error))) });
      assert.equal(await b.summarise(), "agy summary");
      const first = calls;
      await b.summarise();
      assert.equal(calls, first, "Claude Code rests");
      assert.deepEqual(b.prints, ["claude-sonnet-5-5-medium", "claude-sonnet-5-5-medium"]);
      assert.deepEqual([b.pis, b.warnings], [[], []]);
      assert.equal(b.e.compactorStatus().model, "claude-sonnet-5-5-medium");
      const log = lines(join(b.profile, "compactor-runner.jsonl"));
      assert.deepEqual(log.map((l) => [l.route, l.fallback, l.error]), [["Claude Code", "Antigravity", error]]);
    });
  }

  it("Claude Code and agy's Claude both failing: agy's summary model, one notice with both reasons", async () => {
    const prints: string[] = [];
    const b = await agy(
      { compactor: SONNET },
      {
        claudeComplete: async () => Promise.reject(new Error("Not logged in")),
        print: async (o) => {
          prints.push(o.model ?? "");
          if (o.model?.startsWith("claude-")) throw new Error("5-hour third-party usage limit reached");
          return { text: "hydrogen summary", result: { status: "SUCCESS", response: "hydrogen summary" } };
        },
      },
    );
    assert.equal(await b.summarise(), "hydrogen summary");
    assert.equal(await b.summarise(), "hydrogen summary");
    assert.deepEqual(prints, ["claude-sonnet-5-5-medium", "gemini-4-hydrogen-low", "gemini-4-hydrogen-low"]);
    assert.equal(b.warnings.length, 1);
    assert.match(b.warnings[0]!, /Claude Code: Not logged in; Antigravity: 5-hour third-party usage limit reached.*gemini-4-hydrogen-low/);
  });

  it("Claude Code works again after its rest", async () => {
    let fail = true;
    const b = await agy({ compactor: SONNET }, { piRestMs: 30, claudeComplete: async () => (fail ? Promise.reject(new Error("overloaded")) : claudeAnswer) });
    assert.equal(await b.summarise(), "agy summary");
    fail = false;
    await tick(50);
    assert.equal(await b.summarise(), "claude summary");
  });

  it('"engine" is agy\'s own summary model, and a compactor that is not Claude stays on pi: neither asks Claude Code', async () => {
    const own = await agy({ compactor: SONNET, compactorRunner: "engine" });
    assert.equal(await own.summarise(), "agy summary");
    assert.deepEqual([own.prints, own.claudeCalls.length], [["gemini-4-hydrogen-low"], 0]);
    const sol = await agy({ compactor: SOL });
    assert.equal(await sol.summarise(), "pi summary");
    assert.deepEqual([sol.pis, sol.claudeCalls.length], [["openai-codex/gpt-6.1-sol"], 0]);
    const copy = await agy({ compactor: SONNET, setup: true });
    assert.equal(await copy.summarise(), "agy summary", "setup's copy of the host default: agy's own, as before");
    assert.equal(copy.claudeCalls.length, 0);
  });

  it("no Claude Code: agy's own Claude and not a word about Claude Code; with none listed, the one notice as before", async () => {
    const b = await agy({ compactor: SONNET }, { claudeInstalled: () => false });
    assert.equal(await b.summarise(), "agy summary");
    assert.deepEqual([b.prints, b.warnings, lines(join(b.profile, "compactor-runner.jsonl"))], [["claude-sonnet-5-5-medium"], [], []]);
    const none = await agy({ compactor: SONNET }, { claudeInstalled: () => false, catalogue: () => parseAgyModels(NO_CLAUDE_LIST) });
    await none.summarise();
    await none.summarise();
    assert.deepEqual(none.prints, ["gemini-4-hydrogen-low", "gemini-4-hydrogen-low"]);
    assert.equal(none.warnings.length, 1);
    assert.doesNotMatch(none.warnings[0]!, /Claude Code/);
  });

  it("falling back mid-way, the memory's lines stay in order, one for each message", async () => {
    let calls = 0;
    const b = await agy({ compactor: SONNET }, { claudeComplete: async () => (calls++ < 2 ? claudeAnswer : Promise.reject(new Error("You've hit your limit"))) });
    for (let i = 0; i < 8; i++) b.e.memory.append(i % 2 ? "talk" : "user", `message ${i} ${source}`);
    for (let k = 0; k < 300 && b.e.memory.pending; k++) await tick(10);
    assert.equal(b.e.memory.pending, 0);
    const day = `${new Date().toISOString().slice(0, 10)}.jsonl`;
    const leaves = lines(join(b.profile, "tree", day)).filter((n) => n.l === 0).sort((x, y) => x.i - y.i);
    assert.deepEqual(leaves.map((n) => n.i), [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(lines(join(b.profile, "main", day)).map((n) => n.i), [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.ok(new Set(leaves.map((n) => n.text)).size === 2, "both routes wrote some");
  });
});

describe("Codex bot", () => {
  it("no Claude Code: Codex's own summary model with its one notice, as before", async () => {
    const server = new FakeCodexServer();
    const root = join(TMP, `cx${++seq}`);
    mkdirSync(join(root, "p"), { recursive: true });
    writeFileSync(join(root, "p", "config.json"), JSON.stringify({ compactor: SONNET }));
    const host = new CodexHost(join(root, "state"));
    cleanup.push(() => host.close());
    const warnings: string[] = [];
    const opts: CodexEngineOptions = {
      env: { ...process.env, DINOBOT_USER: "Owner", DINOBOT_CODEX_ASK_PERMISSIONS: "" },
      catalogue: () => parseCodexModels(server.models),
      codex: (o) => createCodexSession({ ...o, connect: server.connect, interruptTimeoutMs: 500 }),
      complete: async () => ({ text: "codex summary", usage: { input: 20, output: 4, cacheRead: 0 } }),
      claudeInstalled: () => false,
      warn: (s) => warnings.push(s),
    };
    const e = await host.engine("kit", join(root, "p"), opts);
    const summarise = () => e.compress({ context: view, source, merge: false }, new AbortController().signal);
    assert.equal(await summarise(), "codex summary");
    assert.equal(await summarise(), "codex summary");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /not installed/);
  });
});

describe("the Claude Code route (server/cc/claude-route.ts)", () => {
  const c = { model: "claude-sonnet-5-6", thinking: "medium" };
  const prompt = [{ text: "VIEW", cache: true }, { text: "TASK" }];
  const signal = () => new AbortController().signal;
  it("the first call on a view goes ahead; the others wait until the model answers, then go at once", async () => {
    const open: ClaudeCompleteRequest[] = [];
    const finish: Array<() => void> = [];
    const r = claudeCodeRoute({ dir: TMP, env: () => ({}), complete: (req) => new Promise((done) => (open.push(req), finish.push(() => done(claudeAnswer)))) });
    const all = [1, 2, 3].map(() => r.run(c, "SYS", prompt, signal()));
    const other = r.run(c, "SYS", [{ text: "OTHER VIEW", cache: true }, { text: "TASK" }], signal());
    await tick();
    assert.equal(open.length, 2, "one call for each view");
    open[0]!.onAnswer!();
    await tick();
    assert.equal(open.length, 4, "the rest go before the first is done");
    finish.forEach((f) => f());
    await Promise.all([...all, other]);
  });
  it("a first call that fails lets the next one try", async () => {
    let n = 0;
    const r = claudeCodeRoute({ dir: TMP, env: () => ({}), complete: async () => (await tick(), n++ ? claudeAnswer : Promise.reject(new Error("overloaded"))) });
    const got = await Promise.allSettled([1, 2].map(() => r.run(c, "SYS", prompt, signal())));
    assert.deepEqual(got.map((g) => g.status), ["rejected", "fulfilled"]);
  });
  it("a model this Claude Code does not know runs on its family's alias", async () => {
    const models: string[] = [];
    const r = claudeCodeRoute({
      dir: TMP,
      env: () => ({}),
      complete: async (req) => {
        models.push(req.model);
        if (req.model !== "sonnet") throw new Error("There's an issue with the selected model (claude-sonnet-5-6). It may not exist or you may not have access to it.");
        return { ...claudeAnswer, model: "claude-sonnet-5-5" };
      },
    });
    const got = await r.run(c, "SYS", prompt, signal());
    assert.deepEqual([models, "model" in got && got.model], [["claude-sonnet-5-6", "sonnet"], "claude-sonnet-5-5"]);
  });
  it("no answer in time is a failure, so the summary goes on elsewhere", async () => {
    const r = claudeCodeRoute({ dir: TMP, env: () => ({}), callMs: 30, complete: (req) => new Promise((_, no) => req.signal.addEventListener("abort", () => no(new Error("aborted")))) });
    await assert.rejects(r.run(c, "SYS", prompt, signal()), /no answer/);
  });
});

describe("the call's cache mark (server/cc/claude-complete.ts)", () => {
  it("blocks go as one user message with the mark on the view's block only; every mark lives five minutes", async () => {
    const seen: Array<{ prompt: unknown; options: SdkOptions }> = [];
    const sent: unknown[] = [];
    let answered = 0;
    const sdk = {
      query: (p: { prompt: AsyncIterable<unknown>; options: SdkOptions }) => {
        seen.push(p);
        return {
          async *[Symbol.asyncIterator]() {
            for await (const m of p.prompt) sent.push(m);
            yield { type: "assistant" };
            yield { type: "result", subtype: "success", is_error: false, result: "a line", modelUsage: {} };
          },
          close: () => {},
        };
      },
    } as unknown as ClaudeSdk;
    const dir = join(TMP, `c${++seq}`);
    const r = await sdkClaudeComplete({ sdk: async () => sdk, findClaude: () => "/bin/true" })({
      system: "S",
      prompt: [{ text: "VIEW", cache: true }, { text: "TASK" }],
      model: "claude-sonnet-5-6",
      cwd: dir,
      env: { HOME: dir },
      signal: new AbortController().signal,
      onAnswer: () => answered++,
    });
    assert.equal(r.text, "a line");
    assert.equal(answered, 1);
    assert.deepEqual((sent as Array<{ message: unknown }>).map((m) => m.message), [
      { role: "user", content: [{ type: "text", text: "VIEW", cache_control: { type: "ephemeral" } }, { type: "text", text: "TASK" }] },
    ]);
    assert.equal(seen[0]!.options.env?.FORCE_PROMPT_CACHING_5M, "1");
  });

  it("a summary's prompt: the view's whole blocks, marked at their end, then the task", async () => {
    const b = await agy({ compactor: SONNET });
    await b.summarise();
    const p = b.claudeCalls[0]!.prompt as Array<{ text: string; cache?: boolean }>;
    assert.ok(p.length >= 3);
    assert.equal(p.filter((x) => x.cache).length, 1);
    assert.equal(p.at(-1)!.cache, undefined);
    assert.match(p.at(-1)!.text, /<input>/);
    assert.doesNotMatch(p.slice(0, p.findIndex((x) => x.cache) + 1).map((x) => x.text).join(""), /<input>/);
  });
});

describe("Claude Code for pi bots (server/cc/claude-helper.ts)", () => {
  function setup(o: { complete?: (r: ClaudeCompleteRequest) => Promise<typeof claudeAnswer>; installed?: () => boolean } = {}) {
    const root = join(TMP, `h${++seq}`);
    const botsRoot = join(root, "bots");
    mkdirSync(join(botsRoot, "kit"), { recursive: true });
    writeFileSync(join(botsRoot, "kit", ".optchat-profile"), "kit\n");
    const seen: ClaudeCompleteRequest[] = [];
    const make = () => new ClaudeHelper({ botsRoot, optchatHome: join(root, "optchat"), env: () => ({}), complete: o.complete ?? (async (r) => (seen.push(r), claudeAnswer)), installed: o.installed });
    const helper = make();
    cleanup.push(() => helper.close());
    const ask = (over: Record<string, unknown> = {}, signal = new AbortController().signal) =>
      hostClaudeCode({ OPTCHAT_CLAUDE_CODE: helperSocketPath(botsRoot) })!(
        { cwd: join(botsRoot, "kit"), model: "claude-sonnet-5-6", thinking: "medium", system: "SYS", prompt: [{ text: "VIEW", cache: true }, { text: "TASK" }], ...over } as never,
        signal,
      );
    return { helper, make, ask, seen, botsRoot, root };
  }

  it("answers pi-optchat with the text, tokens and cost of one Claude Code call for that bot", async () => {
    const h = setup();
    await h.helper.ready;
    assert.equal(h.helper.path, helperSocketPath(h.botsRoot));
    assert.equal(statSync(h.helper.path!).mode & 0o777, 0o600, "only this user can open it");
    assert.deepEqual(await h.ask(), { text: "claude summary", model: "claude-sonnet-5-6", tokens: { input_tokens: 30, output_tokens: 5, cache_read_input_tokens: 7, cache_creation_input_tokens: 0 }, costUsd: 0.002 });
    const c = h.seen[0]!;
    assert.deepEqual([c.model, c.effort, c.system, c.botDir, c.cwd], ["claude-sonnet-5-6", "medium", "SYS", join(h.botsRoot, "kit"), join(h.root, "optchat", "profiles", "kit", "claude-summaries")]);
    assert.deepEqual(c.prompt, [{ text: "VIEW", cache: true }, { text: "TASK" }]);
  });

  it("no Claude Code, or not a bot's folder: missing; Claude Code's own error: that error; not a Claude model: refused", async () => {
    const none = setup({ installed: () => false });
    await none.helper.ready;
    assert.equal((await none.ask() as { missing?: boolean }).missing, true);
    const h = setup({ complete: async () => Promise.reject(new Error("Not logged in")) });
    await h.helper.ready;
    assert.equal((await h.ask({ cwd: "/" }) as { missing?: boolean }).missing, true);
    assert.deepEqual(await h.ask(), { error: "Not logged in" });
    assert.match((await h.ask({ model: "gpt-6.1-sol" }) as { error: string }).error, /not a summary request/);
  });

  it("a caller that hangs up stops the call", async () => {
    let stopped = false;
    const h = setup({ complete: (r) => new Promise((_, no) => r.signal.addEventListener("abort", () => ((stopped = true), no(new Error("aborted"))))) });
    await h.helper.ready;
    const stop = new AbortController();
    const asked = h.ask({}, stop.signal);
    await tick(50);
    stop.abort();
    await assert.rejects(asked);
    await tick(50);
    assert.ok(stopped);
  });

  it("closed: the socket is gone (missing); a new one takes the path, over a file a killed daemon left", async () => {
    const h = setup();
    await h.helper.ready;
    h.helper.close();
    await tick();
    assert.equal(existsSync(helperSocketPath(h.botsRoot)), false);
    assert.equal((await h.ask() as { missing?: boolean }).missing, true);
    const second = h.make();
    await second.ready;
    const third = h.make();
    cleanup.push(() => third.close());
    await third.ready;
    assert.ok(third.path);
    assert.equal((await h.ask() as { text?: string }).text, "claude summary");
    second.close();
  });

  it("a bots root too deep for a socket: a private folder in the temp folder", () => {
    const p = helperSocketPath(`/${"deep/".repeat(40)}bots`);
    assert.ok(Buffer.byteLength(p) <= 104, p);
    assert.notEqual(p, helperSocketPath(`/${"deep/".repeat(41)}bots`));
  });
});

describe("the Edit sheet says where a Claude compactor runs, for each engine", () => {
  const note = (id: string, here: boolean, setting: "auto" | "engine" = "auto") => {
    const info = summariesInfo(menuEngine(id)!, null, here)!;
    return runnerNote(setting, SONNET, runnerPreview(setting, SONNET, null, info, true), info, true);
  };
  it("Antigravity: Claude Code, then agy's Claude, then Hydrogen; without Claude Code agy's; \"engine\" agy's own", () => {
    assert.equal(note("antigravity", true), "Summaries run on claude-sonnet-5-6 · medium (Claude Code, your Claude sign-in). If that fails, they run on Claude through agy -p, your Google plan, then on Antigravity (agy -p, your Google plan) on gemini-4-hydrogen · low.");
    assert.equal(note("antigravity", false), "Summaries run on claude-sonnet-5-6 · medium (agy -p, your Google plan). If that fails, they run on Antigravity (agy -p, your Google plan) on gemini-4-hydrogen · low.");
    assert.equal(note("antigravity", true, "engine"), "Summaries run on Antigravity (agy -p, your Google plan) on gemini-4-hydrogen · low.");
  });
  it("Codex: Claude Code; without it, Codex and why", () => {
    assert.match(note("codex", true), /^Summaries run on claude-sonnet-5-6 · medium \(Claude Code, your Claude sign-in\)\. If that fails, they run on Codex/);
    assert.match(note("codex", false), /^Claude Code is not on this computer, so summaries run on Codex/);
  });
  it("pi: Claude Code for a Claude model when it is here; else (or for another model) nothing special", () => {
    const pi = menuEngine("pi")!.summaries;
    assert.equal(selfClaudeNote(pi, SONNET, true), "Summaries run on claude-sonnet-5-6 · medium (Claude Code, your Claude sign-in). If that fails, they run on pi's own Anthropic sign-in, then on the chat's own provider.");
    assert.equal(selfClaudeNote(pi, SONNET, false), null);
    assert.equal(selfClaudeNote(pi, SOL, true), null);
  });
  it("the host tells the app whether it has Claude Code", async () => {
    const root = join(TMP, `m${++seq}`);
    mkdirSync(join(root, "bots", "kit"), { recursive: true });
    writeFileSync(join(root, "bots", "kit", ".optchat-profile"), "kit\n");
    writeFileSync(join(root, "bots", "kit", ".bot.json"), JSON.stringify({ name: "Kit", chat: { provider: "optchat/openai-codex/gpt-6.3-astra" } }));
    mkdirSync(join(root, "optchat", "profiles", "kit"), { recursive: true });
    writeFileSync(join(root, "optchat", "profiles", "kit", "config.json"), JSON.stringify({ compactor: SONNET }));
    for (const here of [true, false]) {
      const got = await new BotFiles({ root: join(root, "bots"), optchatHome: join(root, "optchat"), piAgentDir: join(root, "pi"), claudeCode: () => here }).compactor("kit");
      assert.deepEqual([got.claudeCode, got.summaries], [here, undefined]);
    }
  });
});
