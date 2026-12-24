/**
 * CR1: summaries on an Anthropic (Claude) compactor model never run on the host's pi (the owner, 21-22 Dec: "pi is no
 * longer used for Anthropic"). Each engine runs them the way Anthropic already runs for that bot:
 *
 * - Claude Code: in-session (its own Claude Code), even when the bot or the host names pi.
 * - Antigravity without Claude Code: `agy -p` on agy's own Claude model (`agy models` lists claude-sonnet-5-5-<level>);
 *   not listed: agy's summary model, with one notice. With Claude Code: test/claude-summaries.test.ts.
 * - Codex (no Claude of its own): one Claude Code call on the Claude Agent SDK the Claude Code bots already run on
 *   (server/cc/claude-complete.ts), on their sign-in; when it cannot run: Codex's own summary model, with one notice.
 *
 * Also: a NUL byte in a summary's input (a tool's binary output) never crashes `agy -p` (Node refuses NUL in argv).
 */
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { resolveRunner } from "../shared/compactor-runner";
import { runnerNote, runnerPreview } from "../shared/compactor";
import { CcEngine, compactorPlan, type CcJob } from "../server/cc/engine";
import type { PiRunner } from "../server/cc/pi-runner";
import { AgyHost, type AgyEngineOptions } from "../server/agy/engine";
import { agyPrint, parseAgyModels } from "../server/agy/cli";
import { acpSession } from "../server/engine/acp/session";
import { CodexHost, type CodexEngineOptions } from "../server/codex/engine";
import { createCodexSession } from "../server/codex/session";
import { parseCodexModels } from "../server/codex/models";
import { BotFiles } from "../server/manage";
import { sdkClaudeComplete, type ClaudeCompleteRequest } from "../server/cc/claude-complete";
import type { ClaudeSdk, SdkOptions } from "../server/cc/sdk-types";
import { FakeAgent, TEST_TIMEOUTS } from "./acp-fake-agent";
import { FakeCodexServer } from "./codex-fake-server";
import type { EngineUsage } from "../server/engine/contract";

const TMP = join(import.meta.dirname, "..", ".test-tmp-cr1");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const cleanup: Array<() => Promise<unknown>> = [];
after(async () => {
  for (const c of cleanup.reverse()) await c().catch(() => {});
  rmSync(TMP, { recursive: true, force: true });
});
const promptOf = (r: ClaudeCompleteRequest) => (typeof r.prompt === "string" ? r.prompt : r.prompt.map((b) => b.text).join("\n\n"));
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
let seq = 0;

const SOL = { provider: "openai-codex", model: "gpt-6.1-sol", thinking: "low" as const };
const SONNET = { provider: "anthropic", model: "claude-sonnet-5-5", thinking: "medium" as const };
const AGY_LIST = [
  "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
  "gemini-4-hydrogen-low\tGemini Hydrogen (Low)",
  "claude-sonnet-5-1-medium\tClaude Sonnet 5.1 (Medium)",
  "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
  "claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)",
  "claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)",
  "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
].join("\n");
const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const noPi = (pis: string[]): PiRunner => async (req) => (pis.push(`${req.provider}/${req.model}`), { text: "pi summary", model: req.model });
const source = "a long message that needs a summary ".repeat(20);

describe("runner rules: a Claude compactor never resolves to pi", () => {
  it("Claude Code: the bot's or the host's pi runs a Claude compactor in-session; other models keep pi", () => {
    assert.deepEqual(resolveRunner({ bot: "pi", compactor: SONNET, host: null }), { runner: "in-session", why: "anthropic" });
    assert.deepEqual(resolveRunner({ bot: null, compactor: SONNET, host: "pi" }), { runner: "in-session", why: "anthropic" });
    assert.deepEqual(resolveRunner({ bot: null, compactor: SONNET, host: null }), { runner: "in-session", why: "default" });
    assert.deepEqual(resolveRunner({ bot: "pi", compactor: SOL, host: null }), { runner: "pi", why: "bot" });
    assert.deepEqual(resolveRunner({ bot: null, compactor: SOL, host: null }), { runner: "pi", why: "model" });
  });

  it("an engine with its own completion: the bot's own Claude compactor (or its pi) runs on the engine's Claude route", () => {
    assert.deepEqual(resolveRunner({ bot: null, compactor: SONNET, host: null, ownEngine: true, compactorChosen: true }), { runner: "engine", why: "anthropic" });
    assert.deepEqual(resolveRunner({ bot: "pi", compactor: SONNET, host: null, ownEngine: true }), { runner: "engine", why: "anthropic" });
    // Unchanged: the engine's own summary model when the bot names the engine, or names no compactor of its own.
    assert.deepEqual(resolveRunner({ bot: "engine", compactor: SONNET, host: null, ownEngine: true, compactorChosen: true }), { runner: "engine", why: "bot" });
    assert.deepEqual(resolveRunner({ bot: null, compactor: SONNET, host: "pi", ownEngine: true, compactorChosen: false }), { runner: "engine", why: "default" });
    // A non-Claude compactor of the bot's own still goes to pi.
    assert.deepEqual(resolveRunner({ bot: null, compactor: SOL, host: null, ownEngine: true, compactorChosen: true }), { runner: "pi", why: "model" });
  });

  it("compactorPlan says where the Claude model runs (claude: the model and level)", () => {
    const dir = join(TMP, "plan");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.json"), JSON.stringify({ compactor: SONNET }));
    const own = compactorPlan(dir, null, true);
    assert.deepEqual([own.runner, own.why, own.claude], ["engine", "anthropic", { model: "claude-sonnet-5-5", thinking: "medium" }]);
    writeFileSync(join(dir, "config.json"), JSON.stringify({ compactor: SONNET, compactorRunner: "pi" }));
    const cc = compactorPlan(dir, null, false);
    assert.deepEqual([cc.runner, cc.why, cc.inSession.model], ["in-session", "anthropic", "claude-sonnet-5-5"]);
  });

  it("the Edit sheet agrees and says where it runs", () => {
    const agy = { engine: "antigravity", label: "Antigravity", how: "agy -p, your Google plan", choices: ["auto", "engine", "pi"] as Array<"auto" | "engine" | "pi">, model: "gemini-4-hydrogen · low", claude: "agy -p, your Google plan" };
    const codex = { engine: "codex", label: "Codex", how: "codex exec, your ChatGPT plan", choices: ["auto", "engine", "pi"] as Array<"auto" | "engine" | "pi">, model: "gpt-6-luna · low", claude: "Claude Code, your Claude sign-in" };
    assert.equal(runnerPreview("auto", SONNET, null, agy, true), "engine");
    assert.equal(runnerPreview("pi", SONNET, null, codex, true), "engine");
    assert.equal(runnerPreview("pi", SONNET, null, { choices: ["auto", "in-session", "pi"] }), "in-session");
    assert.equal(runnerNote("auto", SONNET, "engine", agy, true), "Summaries run on claude-sonnet-5-5 · medium (agy -p, your Google plan). If that fails, they run on Antigravity (agy -p, your Google plan) on gemini-4-hydrogen · low.");
    assert.match(runnerNote("auto", SONNET, "engine", codex, true), /^Summaries run on claude-sonnet-5-5 · medium \(Claude Code, your Claude sign-in\)\. If that fails, they run on Codex/);
    assert.doesNotMatch(runnerNote("pi", SONNET, "engine", codex, true), /pi sign-in/);
    // The engine's own model when the bot names its engine, or the compactor is setup's copy.
    assert.match(runnerNote("engine", SONNET, "engine", agy, true), /^Summaries run on Antigravity \(agy -p, your Google plan\) on gemini-4-hydrogen · low\.$/);
    assert.match(runnerNote("auto", SONNET, "engine", agy, false), /on gemini-4-hydrogen · low \(Automatic\)\.$/);
  });
});

describe("bots.compactor (server/manage.ts): no pi for a Claude compactor", () => {
  function host(chat: Record<string, unknown>, config: Record<string, unknown>) {
    const name = `m${++seq}`;
    const root = join(TMP, name, "bots");
    const optchatHome = join(TMP, name, "optchat");
    mkdirSync(join(root, "kit"), { recursive: true });
    writeFileSync(join(root, "kit", ".optchat-profile"), "kit\n");
    writeFileSync(join(root, "kit", ".bot.json"), JSON.stringify({ name: "Kit", chat }));
    const profile = join(optchatHome, "profiles", "kit");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "config.json"), JSON.stringify(config));
    return new BotFiles({ root, optchatHome, piAgentDir: join(TMP, name, "pi"), claudeCode: () => true });
  }
  it("Antigravity, Codex and Claude Code bots naming Sonnet: engine, engine, in-session; the engine says how it runs Claude", async () => {
    const agy = await host({ engine: "antigravity", model: "gemini-4-neon", provider: "optchat-agy/gemini-4-neon" }, { compactor: SONNET }).compactor("kit");
    assert.equal(agy.effectiveRunner, "engine");
    assert.deepEqual([agy.summaries?.claude, agy.summaries?.claudeThen], ["Claude Code, your Claude sign-in", "agy -p, your Google plan"]);
    const codex = await host({ engine: "codex", model: "gpt-6.3-astra", provider: "optchat-codex/gpt-6.3-astra" }, { compactor: SONNET, compactorRunner: "pi" }).compactor("kit");
    assert.equal(codex.effectiveRunner, "engine");
    assert.equal(codex.summaries?.claude, "Claude Code, your Claude sign-in");
    const cc = await host({ engine: "claude-code", model: "opus", provider: "optchat-cc/opus" }, { compactor: SONNET, compactorRunner: "pi" }).compactor("kit");
    assert.equal(cc.effectiveRunner, "in-session");
  });
});

describe("Claude Code bot: Sonnet never touches pi", () => {
  it("compactorRunner pi (or the host's) with Sonnet: the job runs in-session, pi is never called", async () => {
    const dir = join(TMP, `cc${++seq}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.json"), JSON.stringify({ compactor: SONNET, compactorRunner: "pi" }));
    const pis: string[] = [];
    const e = await CcEngine.open("cr-cc", dir, { pi: noPi(pis), hostRunner: () => "pi" });
    cleanup.push(() => e.close());
    e.memory.append("user", "hello ".repeat(300));
    const jobs: CcJob[] = [];
    for (let k = 0; k < 300 && (e.pendingJobs || e.memory.pending); k++) {
      for (const j of e.takeJobs(8)) {
        jobs.push(j);
        await e.handle("POST", "/job", new URLSearchParams(), { id: j.id, text: "summary line", usage: { input_tokens: 9 }, model: j.model });
      }
      await tick(10);
    }
    assert.ok(jobs.length >= 1);
    assert.equal(jobs[0]!.model, "claude-sonnet-5-5");
    assert.deepEqual(pis, []);
    const s = (await e.handle("GET", "/status", new URLSearchParams(), {})).json as { compactor: { runner: string; why: string } };
    assert.deepEqual([s.compactor.runner, s.compactor.why], ["in-session", "anthropic"]);
  });
});

describe("Antigravity bot without Claude Code: Sonnet on agy's own Claude model", () => {
  async function engine(config: Record<string, unknown>, extra: AgyEngineOptions = {}) {
    const agent = await new FakeAgent().listen();
    cleanup.push(() => agent.close());
    const root = join(TMP, `agy${++seq}`);
    const profile = join(root, "p");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "config.json"), JSON.stringify(config));
    const host = new AgyHost(join(root, "agy"));
    cleanup.push(() => host.close());
    const prints: string[] = [];
    const pis: string[] = [];
    const warnings: string[] = [];
    const e = await host.engine("kit", profile, {
      env: { ...process.env, DINOBOT_USER: "Owner", DINOBOT_AGY_ASK_PERMISSIONS: "" },
      claudeInstalled: () => false,
      catalogue: () => parseAgyModels(AGY_LIST),
      acp: (o) => acpSession({ ...o, ...agent.sessionOptions(), timeouts: TEST_TIMEOUTS }),
      hostRunner: () => "pi",
      warn: (s) => warnings.push(s),
      pi: noPi(pis),
      print: async (o) => (prints.push(o.model ?? ""), { text: "agy summary", result: { status: "SUCCESS", response: "agy summary", usage: { input_tokens: 10, output_tokens: 2 } } }),
      ...extra,
    });
    e.setRun({ model: "gemini-4-neon", effort: "medium" });
    const counted: EngineUsage[] = [];
    e.session.on((x) => void (x.type === "usage" && x.usage.kind === "compaction" && counted.push(x.usage)));
    const summarise = () => e.compress({ context: "<chat></chat>", source, merge: false }, new AbortController().signal);
    return { e, prints, pis, warnings, counted, profile, summarise };
  }

  // Bitzer, 20-22 Dec: 220 "pi compactor failed (anthropic/claude-sonnet-5-5): 503".
  it("the bot's own Sonnet: agy -p --model claude-sonnet-5-5-medium, no pi; usage and status say so", async () => {
    const b = await engine({ compactor: SONNET });
    assert.equal(await b.summarise(), "agy summary");
    assert.deepEqual(b.prints, ["claude-sonnet-5-5-medium"]);
    assert.deepEqual(b.pis, []);
    const u = lines(join(b.profile, "compactor-usage.jsonl"));
    assert.deepEqual([u[0].runner, u[0].model], ["engine", "claude-sonnet-5-5-medium"]);
    assert.deepEqual(b.counted.map((c) => [c.engine, c.model]), [["Antigravity", "claude-sonnet-5-5-medium"]]);
    assert.deepEqual(b.e.compactorStatus(), { runner: "engine", why: "anthropic", model: "claude-sonnet-5-5-medium" });
  });

  it("compactorRunner pi with Sonnet (Yoda): agy's Sonnet too", async () => {
    const b = await engine({ compactor: { ...SONNET, thinking: "high" }, compactorRunner: "pi" });
    await b.summarise();
    assert.deepEqual(b.prints, ["claude-sonnet-5-5-high"]);
    assert.deepEqual(b.pis, []);
  });

  // STEER-2, 22 Dec: every profile names Sonnet 5.6; agy lists only 5.5. The newest Sonnet agy lists, same level.
  it("a version agy does not list (claude-sonnet-5-6): agy's newest Sonnet at the same level, shown as what ran", async () => {
    const b = await engine({ compactor: { ...SONNET, model: "claude-sonnet-5-6" } });
    assert.equal(await b.summarise(), "agy summary");
    assert.deepEqual(b.prints, ["claude-sonnet-5-5-medium"]);
    assert.deepEqual(b.pis, []);
    assert.deepEqual(b.warnings, []);
    assert.equal(lines(join(b.profile, "compactor-usage.jsonl"))[0].model, "claude-sonnet-5-5-medium");
    assert.deepEqual(b.e.compactorStatus(), { runner: "engine", why: "anthropic", model: "claude-sonnet-5-5-medium" });
    const high = await engine({ compactor: { ...SONNET, model: "claude-sonnet-5-6", thinking: "high" }, compactorRunner: "pi" });
    await high.summarise();
    assert.deepEqual(high.prints, ["claude-sonnet-5-5-high"]);
  });

  it("never another family: Haiku with only Sonnet and Opus listed is agy's summary model, one notice", async () => {
    const b = await engine({ compactor: { ...SONNET, model: "claude-haiku-5-5" } });
    await b.summarise();
    assert.deepEqual(b.prints, ["gemini-4-hydrogen-low"]);
    assert.equal(b.warnings.length, 1);
  });

  it("agy lists no Claude: its summary model, one notice for many summaries, never pi", async () => {
    const b = await engine({ compactor: SONNET }, { catalogue: () => parseAgyModels("gemini-4-hydrogen-low\tGemini Hydrogen (Low)\n") });
    await b.summarise();
    await b.summarise();
    assert.deepEqual(b.prints, ["gemini-4-hydrogen-low", "gemini-4-hydrogen-low"]);
    assert.deepEqual(b.pis, []);
    assert.equal(b.warnings.filter((w) => /claude-sonnet-5-5/.test(w)).length, 1);
  });

  it("agy's Sonnet failing: agy's summary model, one notice; never pi", async () => {
    const prints: string[] = [];
    const b = await engine(
      { compactor: SONNET },
      {
        print: async (o) => {
          prints.push(o.model ?? "");
          if (o.model?.startsWith("claude-")) throw new Error("model unavailable");
          return { text: "hydrogen summary", result: { status: "SUCCESS", response: "hydrogen summary" } };
        },
      },
    );
    assert.equal(await b.summarise(), "hydrogen summary");
    await b.summarise();
    assert.deepEqual(b.pis, []);
    assert.ok(prints.includes("gemini-4-hydrogen-low"));
    assert.equal(b.warnings.filter((w) => /claude-sonnet-5-5/.test(w)).length, 1);
  });
});

describe("Codex bot: Sonnet through the Claude Code SDK; Codex's own model when that cannot run", () => {
  async function engine(config: Record<string, unknown>, extra: CodexEngineOptions = {}) {
    const server = new FakeCodexServer();
    const root = join(TMP, `cx${++seq}`);
    const profile = join(root, "profile");
    mkdirSync(profile, { recursive: true });
    mkdirSync(join(root, "bot"), { recursive: true });
    writeFileSync(join(profile, "config.json"), JSON.stringify(config));
    const host = new CodexHost(join(root, "state"));
    cleanup.push(() => host.close());
    const codexCalls: Array<string | undefined> = [];
    const claudeCalls: ClaudeCompleteRequest[] = [];
    const pis: string[] = [];
    const warnings: string[] = [];
    const e = await host.engine("kit", profile, {
      env: { ...process.env, DINOBOT_USER: "Owner", DINOBOT_CODEX_ASK_PERMISSIONS: "" },
      botDir: join(root, "bot"),
      catalogue: () => parseCodexModels(server.models),
      codex: (o) => createCodexSession({ ...o, connect: server.connect, interruptTimeoutMs: 500 }),
      complete: async (o) => (codexCalls.push(o.model), { text: "codex summary", usage: { input: 20, output: 4, cacheRead: 0 } }),
      claudeComplete: async (req) => (claudeCalls.push(req), { text: "claude summary", usage: { input_tokens: 30, output_tokens: 5, cache_read_input_tokens: 7 }, costUsd: 0.002, model: "claude-sonnet-5-5" }),
      pi: noPi(pis),
      hostRunner: () => "pi",
      warn: (s) => warnings.push(s),
      ...extra,
    });
    const counted: EngineUsage[] = [];
    e.session.on((x) => void (x.type === "usage" && x.usage.kind === "compaction" && counted.push(x.usage)));
    const summarise = () => e.compress({ context: "<chat></chat>", source, merge: false }, new AbortController().signal);
    return { e, codexCalls, claudeCalls, pis, warnings, counted, profile, root, summarise };
  }

  // Peggy (Codex) names Sonnet: it went to pi.
  it("the bot's own Sonnet: one Claude Code SDK call (system, prompt, the exact model, medium, the bot's folder), no codex exec, no pi", async () => {
    const b = await engine({ compactor: SONNET });
    assert.equal(await b.summarise(), "claude summary");
    assert.equal(b.claudeCalls.length, 1);
    const c = b.claudeCalls[0]!;
    assert.deepEqual([c.model, c.effort, c.botDir], ["claude-sonnet-5-5", "medium", join(b.root, "bot")]);
    assert.match(c.system, /Compaction/);
    assert.match(promptOf(c), /Compaction: compress/);
    assert.deepEqual(b.codexCalls, []);
    assert.deepEqual(b.pis, []);
    const u = lines(join(b.profile, "compactor-usage.jsonl"));
    assert.deepEqual([u[0].runner, u[0].model, u[0].costUsd], ["engine", "claude-sonnet-5-5", 0.002]);
    assert.deepEqual(b.counted.map((x) => [x.engine, x.model, x.input, x.output, x.cacheRead, x.costUsd]), [["Claude Code", "claude-sonnet-5-5", 30, 5, 7, 0.002]]);
    assert.deepEqual(b.e.compactorStatus(), { runner: "engine", why: "anthropic", model: "claude-sonnet-5-5 (Claude Code)" });
  });

  it("compactorRunner pi with Sonnet: the SDK call too, never pi", async () => {
    const b = await engine({ compactor: SONNET, compactorRunner: "pi" });
    await b.summarise();
    assert.equal(b.claudeCalls.length, 1);
    assert.deepEqual(b.pis, []);
  });

  it("the SDK cannot run (not installed, signed out, an error): codex exec on Codex's summary model, ONE notice, never pi", async () => {
    const b = await engine({ compactor: SONNET }, { claudeComplete: async () => { throw new Error("Claude Code is not signed in"); } });
    assert.equal(await b.summarise(), "codex summary");
    assert.equal(await b.summarise(), "codex summary");
    assert.equal(b.codexCalls.length, 2);
    assert.deepEqual(b.pis, []);
    const notes = b.warnings.filter((w) => /claude-sonnet-5-5/.test(w));
    assert.equal(notes.length, 1, notes.join("\n"));
    assert.match(notes[0]!, /not signed in.*Codex/);
    const log = lines(join(b.profile, "compactor-runner.jsonl"));
    assert.ok(log.length >= 1 && log.every((l) => l.runner === "claude" && l.fallback === "engine"));
  });
});

describe("the Claude Code SDK one-shot (server/cc/claude-complete.ts)", () => {
  const result = { type: "result", subtype: "success", is_error: false, result: "a line", total_cost_usd: 0.0031, usage: { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 5, cache_creation_input_tokens: 0 }, modelUsage: { "claude-sonnet-5-5": {} } };
  function fakeSdk(messages: unknown[], seen: Array<{ prompt: unknown; options: SdkOptions }>): ClaudeSdk {
    return {
      query: ((params: { prompt: unknown; options: SdkOptions }) => {
        seen.push(params);
        return {
          async *[Symbol.asyncIterator]() {
            for (const m of messages) yield m;
          },
          interrupt: async () => {},
          close: () => {},
        };
      }) as ClaudeSdk["query"],
    };
  }
  function bot(meta: Record<string, unknown>) {
    const dir = join(TMP, `b${++seq}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".bot.json"), JSON.stringify(meta));
    const claude = join(dir, "claude");
    writeFileSync(claude, "#!/bin/sh\n");
    chmodSync(claude, 0o755);
    return { dir, claude };
  }

  it("one turn, no tools, no settings, the system prompt and model; the bot's Claude Code route (its proxy); text, usage and cost back", async () => {
    const b = bot({ cc: { baseUrl: "http://gw:8080/team" } });
    const seen: Array<{ prompt: unknown; options: SdkOptions }> = [];
    const complete = sdkClaudeComplete({ sdk: async () => fakeSdk([{ type: "system" }, result], seen) });
    const r = await complete({
      system: "SYS",
      prompt: "PROMPT",
      model: "sonnet",
      effort: "medium",
      cwd: join(b.dir, "claude-summaries"),
      botDir: b.dir,
      env: { HOME: b.dir, PATH: "/usr/bin", DINOBOT_CLAUDE_BIN: b.claude, ANTHROPIC_API_KEY: "never-passed" },
      signal: new AbortController().signal,
    });
    assert.deepEqual(r, { text: "a line", usage: result.usage, costUsd: 0.0031, model: "claude-sonnet-5-5" });
    const { prompt, options: o } = seen[0]!;
    assert.equal(prompt, "PROMPT");
    assert.deepEqual([o.systemPrompt, o.model, o.effort, o.maxTurns, o.tools, o.settingSources, o.persistSession, o.pathToClaudeCodeExecutable], ["SYS", "sonnet", "medium", 1, [], [], false, b.claude]);
    assert.equal(o.env?.ANTHROPIC_BASE_URL, "http://gw:8080/team");
    assert.equal(o.env?.ANTHROPIC_API_KEY, undefined, "never an API key from the daemon's env");
    assert.equal(o.env?.CLAUDE_CONFIG_DIR, join(b.dir, "claude-summaries", "claude-config"), "through a proxy: a config folder with no login");
    assert.ok(existsSync(join(b.dir, "claude-summaries")));
  });

  it("no proxy: Claude Code's own login (no config folder of ours unless DINOBOT_CLAUDE_CONFIG_DIR)", async () => {
    const b = bot({});
    const seen: Array<{ prompt: unknown; options: SdkOptions }> = [];
    const complete = sdkClaudeComplete({ sdk: async () => fakeSdk([result], seen) });
    await complete({ system: "S", prompt: "P", model: "sonnet", cwd: join(b.dir, "s"), botDir: b.dir, env: { HOME: b.dir, DINOBOT_CLAUDE_BIN: b.claude }, signal: new AbortController().signal });
    assert.equal(seen[0]!.options.env?.CLAUDE_CONFIG_DIR, undefined);
    assert.equal(seen[0]!.options.env?.ANTHROPIC_BASE_URL, undefined);
  });

  it("failures reject with Claude Code's words: no claude, the SDK not loadable, an error result, no result", async () => {
    const b = bot({});
    const req = (env: Record<string, string>) => ({ system: "S", prompt: "P", model: "sonnet", cwd: join(b.dir, "s"), botDir: b.dir, env, signal: new AbortController().signal });
    await assert.rejects(sdkClaudeComplete({ sdk: async () => fakeSdk([result], []), findClaude: () => null })(req({ HOME: b.dir })), /Claude Code is not installed/);
    await assert.rejects(sdkClaudeComplete({ sdk: async () => { throw new Error("npm registry: HTTP 503"); } })(req({ HOME: b.dir, DINOBOT_CLAUDE_BIN: b.claude })), /HTTP 503/);
    await assert.rejects(
      sdkClaudeComplete({ sdk: async () => fakeSdk([{ ...result, subtype: "error_during_execution", is_error: true, result: "Not logged in · Please run /login" }], []) })(req({ HOME: b.dir, DINOBOT_CLAUDE_BIN: b.claude })),
      /Not logged in/,
    );
    await assert.rejects(sdkClaudeComplete({ sdk: async () => fakeSdk([{ type: "system" }], []) })(req({ HOME: b.dir, DINOBOT_CLAUDE_BIN: b.claude })), /no result/);
  });
});

describe("agy -p with a NUL byte in the summary's input", () => {
  // Bitzer node 5390+1, 19-22 Dec: a run_command echo held a binary's output; Node refused the argv
  // ("The argument 'args[1]' must be a string without null bytes"), so that node was never summarised.
  it("does not crash; agy gets the prompt without the NUL", async () => {
    const dir = join(TMP, `nul${++seq}`);
    mkdirSync(dir, { recursive: true });
    const bin = join(dir, "fake-agy");
    const argsFile = join(dir, "args");
    writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\necho '{"status":"SUCCESS","response":"a line"}'\n`);
    chmodSync(bin, 0o755);
    const r = await agyPrint({ prompt: "<instructions>\nx\n</instructions>\n\nbash: ELF\u0002\u0001\u0000\u0000tail", cwd: join(dir, "cwd"), env: { PATH: process.env.PATH, HOME: dir, AGY_BIN: bin } });
    assert.equal(r.text, "a line");
    const args = readFileSync(argsFile, "utf8");
    assert.match(args, /bash: ELF\u0002\u0001tail/);
    assert.doesNotMatch(args, /\u0000/);
  });

  it("through the Antigravity engine: a NUL in a message is summarised", async () => {
    const agent = await new FakeAgent().listen();
    cleanup.push(() => agent.close());
    const root = join(TMP, `nule${++seq}`);
    const profile = join(root, "p");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "config.json"), JSON.stringify({ compactor: SOL, setup: true }));
    const bin = join(root, "fake-agy");
    writeFileSync(bin, `#!/bin/sh\necho '{"status":"SUCCESS","response":"binary output summarised"}'\n`);
    chmodSync(bin, 0o755);
    const host = new AgyHost(join(root, "agy"));
    cleanup.push(() => host.close());
    const e = await host.engine("kit", profile, {
      env: { ...process.env, AGY_BIN: bin, DINOBOT_USER: "Owner", DINOBOT_AGY_ASK_PERMISSIONS: "" },
      claudeInstalled: () => false,
      catalogue: () => parseAgyModels(AGY_LIST),
      acp: (o) => acpSession({ ...o, ...agent.sessionOptions(), timeouts: TEST_TIMEOUTS }),
    });
    const text = await e.compress({ context: "<chat>run_command output: \u0000\u0000ELF</chat>", source: `bash: ELF\u0000\u0000 ${source}`, merge: false }, new AbortController().signal);
    assert.equal(text, "binary output summarised");
  });
});
