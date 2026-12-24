/**
 * AS1: where an Antigravity bot's memory summaries run, as a visible config option. The runner `"engine"` (the bot's
 * own engine's one-shot completion, contract caps.complete: Antigravity's `agy -p`) is the default for such engines,
 * refused for others; pi stays a choice; Claude Code bots are unchanged. Covers the shared rules (parse, resolve,
 * the engine table), the host (bots.compactor / bots.set-compactor), the engine (where a summary really runs, and the
 * usage log), and the Edit sheet's words.
 */
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { botRunner, botRunners, parseHostRunner, parseRunner, resolveRunner, summaryRunners } from "../shared/compactor-runner";
import { engineById } from "../shared/engines";
import { engineSummaryLine, ownEngine, runnerLabel, runnerNote, runnerPreview } from "../shared/compactor";
import { parseSettings } from "../server/settings";
import { BotFiles, ManageError } from "../server/manage";
import { compactorPlan } from "../server/cc/memory-host";
import { AgyHost, type AgyEngineOptions } from "../server/agy/engine";
import { parseAgyModels } from "../server/agy/cli";
import { acpSession } from "../server/engine/acp/session";
import { FakeAgent, TEST_TIMEOUTS } from "./acp-fake-agent";
import type { EngineUsage } from "../server/engine/contract";

const TMP = join(import.meta.dirname, "..", ".test-tmp-as1");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const cleanup: Array<() => Promise<unknown>> = [];
after(async () => {
  for (const c of cleanup.reverse()) await c().catch(() => {});
  rmSync(TMP, { recursive: true, force: true });
});

const SOL = { provider: "openai-codex", model: "gpt-6.1-sol", thinking: "low" as const };
const SONNET = { provider: "anthropic", model: "claude-sonnet-5-5", thinking: "medium" as const };

describe("runner rules (shared/compactor-runner.ts)", () => {
  it("parses engine; the host default never takes it", () => {
    assert.equal(parseRunner("engine"), "engine");
    assert.equal(parseRunner("pi"), "pi");
    assert.equal(parseRunner("cc"), "in-session");
    assert.equal(parseRunner("agy"), null);
    assert.equal(parseHostRunner("engine"), null);
    assert.equal(parseHostRunner("pi"), "pi");
    assert.equal(parseSettings({ compactorRunner: "engine" }).compactorRunner, null);
  });

  it("an engine with its own completion: engine by default whatever the host default, unless the bot names its own compactor; pi when the bot says", () => {
    // No compactor of the bot's own (none, or setup's host default): the engine, as before (Hydrogen-low on agy).
    assert.deepEqual(resolveRunner({ bot: null, compactor: SOL, host: "pi", ownEngine: true }), { runner: "engine", why: "default" });
    assert.deepEqual(resolveRunner({ bot: null, compactor: SONNET, host: "in-session", ownEngine: true }), { runner: "engine", why: "default" });
    assert.deepEqual(resolveRunner({ bot: null, compactor: SONNET, host: null, ownEngine: true, compactorChosen: false }), { runner: "engine", why: "default" });
    // the owner, 9 Dec: "continue using Sonnet for summaries across all bots": a compactor the bot's profile names runs them,
    // a Claude one the engine's own way (CR1: never on pi), any other on pi.
    assert.deepEqual(resolveRunner({ bot: null, compactor: SONNET, host: null, ownEngine: true, compactorChosen: true }), { runner: "engine", why: "anthropic" });
    assert.deepEqual(resolveRunner({ bot: null, compactor: SOL, host: "in-session", ownEngine: true, compactorChosen: true }), { runner: "pi", why: "model" });
    // A bot that chose its engine keeps it, its own compactor or not.
    assert.deepEqual(resolveRunner({ bot: "engine", compactor: SONNET, host: null, ownEngine: true, compactorChosen: true }), { runner: "engine", why: "bot" });
    // Claude Code bots: the flag changes nothing.
    assert.deepEqual(resolveRunner({ bot: null, compactor: SONNET, host: null, compactorChosen: true }), { runner: "in-session", why: "default" });
    assert.deepEqual(resolveRunner({ bot: "engine", compactor: SOL, host: null, ownEngine: true }), { runner: "engine", why: "bot" });
    assert.deepEqual(resolveRunner({ bot: "pi", compactor: SOL, host: null, ownEngine: true }), { runner: "pi", why: "bot" });
    assert.deepEqual(resolveRunner({ bot: "pi", compactor: SONNET, host: null, ownEngine: true }), { runner: "engine", why: "anthropic" });
    // Before AS1 an Antigravity bot's "in-session" meant its own engine: it still does.
    assert.deepEqual(resolveRunner({ bot: "in-session", compactor: SOL, host: null, ownEngine: true }), { runner: "engine", why: "bot" });
  });

  it("Claude Code (no own completion): engine is no setting; FF1's rules unchanged", () => {
    assert.deepEqual(resolveRunner({ bot: "engine", compactor: SONNET, host: null }), { runner: "in-session", why: "default" });
    assert.deepEqual(resolveRunner({ bot: "engine", compactor: SOL, host: null }), { runner: "pi", why: "model" });
    assert.deepEqual(resolveRunner({ bot: "engine", compactor: SONNET, host: "pi" }), { runner: "in-session", why: "anthropic" });
    assert.deepEqual(resolveRunner({ bot: "engine", compactor: SOL, host: "pi" }), { runner: "pi", why: "model" });
    assert.deepEqual(resolveRunner({ bot: null, compactor: SONNET, host: "engine" }), { runner: "in-session", why: "default" });
    assert.deepEqual(resolveRunner({ bot: "in-session", compactor: SOL, host: "pi" }), { runner: "in-session", why: "bot" });
    assert.equal(botRunner("engine", false), null);
    assert.equal(botRunner("in-session", true), "engine");
    assert.deepEqual(botRunners(true), ["engine", "pi"]);
    assert.deepEqual(botRunners(false), ["in-session", "pi"]);
  });

  it("the engine table: the choices follow the engine's summaries runner; pi bots have none (pi-optchat writes their summaries)", () => {
    assert.deepEqual(summaryRunners(engineById("antigravity")), ["auto", "engine", "pi"]);
    assert.deepEqual(summaryRunners(engineById("claude-code")), ["auto", "in-session", "pi"]);
    assert.equal(summaryRunners(engineById("pi")), null);
    assert.equal(summaryRunners(null), null);
    assert.match(engineById("antigravity")!.summaries.how, /agy -p/);
    assert.equal(engineById("antigravity")!.summaries.runner, "engine");
    // A new engine gets the choice from its table entry, not by name.
    const codex = { ...engineById("antigravity")!, id: "codex", label: "Codex" };
    assert.deepEqual(summaryRunners(codex), ["auto", "engine", "pi"]);
    assert.deepEqual(summaryRunners({ ...codex, summaries: { runner: "in-session" as const } }), ["auto", "in-session", "pi"]);
  });

  it("compactorPlan: an own-engine bot's own compactor (no setup marker) runs the engine's Claude route; setup's default or none: engine", () => {
    const dir = join(TMP, "plan");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.json"), JSON.stringify({ compactor: SONNET }));
    assert.deepEqual([compactorPlan(dir, null, true).runner, compactorPlan(dir, null, true).why, compactorPlan(dir, null, true).claude?.model], ["engine", "anthropic", "claude-sonnet-5-5"]);
    writeFileSync(join(dir, "config.json"), JSON.stringify({ compactor: SOL }));
    assert.deepEqual([compactorPlan(dir, null, true).runner, compactorPlan(dir, null, true).pi.model], ["pi", SOL.model]);
    // Setup's copy of the host default (lib/bots.mjs, manage.ts: `setup: true`): a fresh install is unchanged.
    writeFileSync(join(dir, "config.json"), JSON.stringify({ compactor: SONNET, setup: true }));
    assert.equal(compactorPlan(dir, null, true).runner, "engine");
    rmSync(join(dir, "config.json"));
    assert.equal(compactorPlan(dir, null, true).runner, "engine", "no config.json (an agy-only sign-in): engine");
    writeFileSync(join(dir, "config.json"), JSON.stringify({ compactor: SOL, setup: true }));
    assert.equal(compactorPlan(dir, "pi", true).runner, "engine");
    assert.equal(compactorPlan(dir, "pi", false).runner, "pi");
    writeFileSync(join(dir, "config.json"), JSON.stringify({ compactor: SONNET, compactorRunner: "engine" }));
    assert.equal(compactorPlan(dir, null, true).runner, "engine");
    const cc = compactorPlan(dir, null, false);
    assert.equal(cc.runner, "in-session");
    assert.equal(cc.ignored, "engine");
    assert.equal(compactorPlan(dir, null, true).ignored, undefined);
  });
});

describe("Edit sheet words (shared/compactor.ts)", () => {
  const AGY = { label: "Antigravity", how: "agy -p, your Google plan", choices: ["auto", "engine", "pi"] as const, model: "gemini-4-neon · medium" };
  const agy = { ...AGY, choices: [...AGY.choices] };
  const CC = { label: "Claude Code", how: null, choices: ["auto", "in-session", "pi"] as Array<"auto" | "in-session" | "pi">, model: null };

  it("chips carry the engine's name; no Claude Code on an Antigravity bot", () => {
    assert.deepEqual(agy.choices.map((id) => runnerLabel(id, agy)), ["Automatic", "Antigravity", "pi"]);
    assert.deepEqual(CC.choices.map((id) => runnerLabel(id, CC)), ["Automatic", "Claude Code", "pi"]);
    assert.equal(ownEngine(agy), true);
    assert.equal(ownEngine(CC), false);
  });

  it("the note says Antigravity, how, and the model; pi falls back to Antigravity", () => {
    assert.equal(runnerPreview("auto", SOL, "pi", agy), "engine");
    assert.equal(runnerPreview("pi", SOL, null, agy), "pi");
    assert.equal(runnerPreview("pi", SONNET, null, agy), "engine", "CR1: pi is not used for Claude models");
    const auto = runnerNote("auto", SOL, "engine", agy);
    assert.equal(auto, "Summaries run on Antigravity (agy -p, your Google plan) on gemini-4-neon · medium (Automatic).");
    assert.doesNotMatch(auto, /Claude/);
    assert.match(runnerNote("pi", SOL, "pi", agy), /pi sign-in.*If pi fails, they run on Antigravity\./);
    assert.doesNotMatch(runnerNote("pi", SOL, "pi", agy), /Claude/);
    assert.equal(engineSummaryLine({ ...agy, model: null }), "Antigravity (agy -p, your Google plan) on the chat's model (Antigravity's default)");
    // Claude Code bots: FF1's words.
    assert.match(runnerNote("auto", SONNET, "in-session", CC), /Claude Code session \(Automatic\)/);
    assert.match(runnerNote("in-session", SOL, "in-session", CC), /Haiku/);
  });
});

/** A bots root with one bot on the given chat, its profile's config.json, and BotFiles over it. */
function host(name: string, chat: Record<string, unknown> | null, config: Record<string, unknown> | null) {
  const root = join(TMP, name, "bots");
  const optchatHome = join(TMP, name, "optchat");
  mkdirSync(join(root, "kit"), { recursive: true });
  writeFileSync(join(root, "kit", ".optchat-profile"), "kit\n");
  writeFileSync(join(root, "kit", ".bot.json"), JSON.stringify({ name: "Kit", ...(chat ? { chat } : {}) }));
  const profile = join(optchatHome, "profiles", "kit");
  mkdirSync(profile, { recursive: true });
  if (config) writeFileSync(join(profile, "config.json"), `${JSON.stringify(config, null, 2)}\n`);
  return { root, profile, files: new BotFiles({ root, optchatHome, piAgentDir: join(TMP, name, "pi"), claudeCode: () => true }) };
}

describe("bots.compactor / bots.set-compactor (server/manage.ts)", () => {
  const AGY_CHAT = { engine: "antigravity", model: "gemini-4-neon", thinkingOptionId: "medium", provider: "optchat-agy/gemini-4-neon" };

  it("an Antigravity bot: summaries on Antigravity by default on its summary model, even with a host default of pi", async () => {
    const h = host("m1", AGY_CHAT, { compactor: SOL, setup: true });
    writeFileSync(join(h.root, ".settings.json"), JSON.stringify({ compactorRunner: "pi" }));
    const got = await h.files.compactor("kit");
    assert.equal(got.runner, "auto");
    assert.equal(got.effectiveRunner, "engine");
    assert.equal(got.compactorChosen, false);
    assert.equal(got.ccBot, false);
    assert.deepEqual(got.summaries, { engine: "antigravity", label: "Antigravity", how: "agy -p, your Google plan", choices: ["auto", "engine", "pi"], model: "gemini-4-hydrogen · low", claude: "Claude Code, your Claude sign-in", claudeThen: "agy -p, your Google plan" });
  });

  it("an Antigravity bot whose profile names its own compactor: automatic runs it on Claude (not pi), and says so to the app", async () => {
    const h = host("m1b", AGY_CHAT, { compactor: SONNET });
    const got = await h.files.compactor("kit");
    assert.equal(got.runner, "auto");
    assert.equal(got.effectiveRunner, "engine");
    assert.equal(got.compactorChosen, true);
    // The app's preview (runnerPreview) agrees, and "Antigravity" stays a choice that wins.
    assert.equal(runnerPreview("auto", SONNET, null, got.summaries, true), "engine");
    assert.equal(runnerPreview("engine", SONNET, null, got.summaries, true), "engine");
    assert.equal(runnerPreview("auto", SONNET, null, got.summaries, false), "engine");
    assert.equal((await h.files.setCompactor("kit", SONNET, "engine")).effectiveRunner, "engine");
  });

  it("a compactor picked in the Edit sheet over setup's copy is the bot's own: the setup marker goes, summaries move to it", async () => {
    const h = host("m1c", AGY_CHAT, { compactor: SOL, subagent: SOL, setup: true });
    assert.equal((await h.files.compactor("kit")).compactorChosen, false);
    const set = await h.files.setCompactor("kit", SONNET);
    assert.equal(set.compactorChosen, true);
    assert.equal(set.effectiveRunner, "engine");
    const written = JSON.parse(readFileSync(join(h.profile, "config.json"), "utf8"));
    assert.equal(written.setup, undefined, "no longer setup's copy: a later Choose models leaves it");
    assert.deepEqual(written.compactor, SONNET);
    assert.deepEqual(written.subagent, SOL);
    assert.equal((await h.files.compactor("kit")).compactorChosen, true);
  });

  it("an Antigravity bot sets engine or pi; in-session is refused; a legacy in-session reads as engine", async () => {
    const h = host("m2", AGY_CHAT, { compactor: SOL, subagent: SOL });
    const path = join(h.profile, "config.json");
    const set = await h.files.setCompactor("kit", SOL, "pi");
    assert.equal(set.runner, "pi");
    assert.equal(set.effectiveRunner, "pi");
    assert.equal(JSON.parse(readFileSync(path, "utf8")).compactorRunner, "pi");
    assert.equal((await h.files.setCompactor("kit", SOL, "engine")).effectiveRunner, "engine");
    assert.equal(JSON.parse(readFileSync(path, "utf8")).compactorRunner, "engine");
    await assert.rejects(h.files.setCompactor("kit", SOL, "in-session"), (e: Error) => e instanceof ManageError && /Antigravity bots cannot run summaries on "in-session"/.test(e.message));
    assert.equal(JSON.parse(readFileSync(path, "utf8")).compactorRunner, "engine", "a refused runner writes nothing");
    writeFileSync(path, JSON.stringify({ compactor: SOL, compactorRunner: "in-session" }));
    const legacy = await h.files.compactor("kit");
    assert.equal(legacy.runner, "engine");
    assert.equal(legacy.effectiveRunner, "engine");
    // A bare Antigravity chat (agy's own default model): the summaries' own model all the same.
    const bare = host("m2b", { engine: "antigravity", provider: "optchat-agy" }, { compactor: SOL });
    assert.equal((await bare.files.compactor("kit")).summaries?.model, "gemini-4-hydrogen · low");
  });

  it("a Claude Code bot: engine is refused and reads as automatic; FF1 otherwise unchanged", async () => {
    const h = host("m3", { engine: "claude-code", model: "opus", provider: "optchat-cc/opus" }, { compactor: SONNET });
    const path = join(h.profile, "config.json");
    const before = readFileSync(path, "utf8");
    await assert.rejects(h.files.setCompactor("kit", SONNET, "engine"), /Claude Code bots cannot run summaries on "engine"/);
    assert.equal(readFileSync(path, "utf8"), before, "nothing written, no .bak");
    await assert.rejects(h.files.setCompactor("kit", SONNET, "gpu" as never), /Not a compactor runner/);
    writeFileSync(path, JSON.stringify({ compactor: SONNET, compactorRunner: "engine" }));
    const got = await h.files.compactor("kit");
    assert.equal(got.runner, "auto");
    assert.equal(got.effectiveRunner, "in-session");
    assert.equal(got.ccBot, true);
    assert.deepEqual(got.summaries?.choices, ["auto", "in-session", "pi"]);
    assert.equal(got.summaries?.how, "the bot's Claude Code session");
    assert.equal((await h.files.setCompactor("kit", SONNET, "in-session")).runner, "in-session");
  });

  it("a pi bot has no runner choice", async () => {
    const h = host("m4", null, { compactor: SOL });
    const got = await h.files.compactor("kit");
    assert.equal(got.summaries, undefined);
    assert.equal(got.ccBot, false);
    await assert.rejects(h.files.setCompactor("kit", SOL, "engine"), /cannot run summaries/);
  });
});

describe("where an Antigravity bot's summary really runs (AgyEngine)", () => {
  const CLAUDE_LIST = "gemini-4-neon-medium\tGemini 4 Neon (Medium)\nclaude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)\n";
  let k = 0;
  async function engine(config: Record<string, unknown>, extra: AgyEngineOptions = {}) {
    const agent = await new FakeAgent().listen();
    cleanup.push(() => agent.close());
    const root = join(TMP, `e${++k}`);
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
      catalogue: () => parseAgyModels("gemini-4-neon-medium\tGemini 4 Neon (Medium)\n"),
      acp: (o) => acpSession({ ...o, ...agent.sessionOptions(), timeouts: TEST_TIMEOUTS }),
      hostRunner: () => "pi",
      warn: (s) => warnings.push(s),
      pi: async (req) => (pis.push(`${req.provider}/${req.model}`), { text: "pi summary", model: `${req.provider}/${req.model}`, usage: { input: 900, output: 40, cacheRead: 100, cacheWrite: 0, cost: { total: 0.0042 } } }),
      print: async (o) => (prints.push(o.model ?? ""), { text: "agy summary", result: { status: "SUCCESS", response: "agy summary", usage: { input_tokens: 10, output_tokens: 2 } } }),
      ...extra,
    });
    e.setRun({ model: "gemini-4-neon", effort: "medium" });
    const counted: EngineUsage[] = [];
    e.session.on((x) => void (x.type === "usage" && x.usage.kind === "compaction" && counted.push(x.usage)));
    const usage = () => readFileSync(join(profile, "compactor-usage.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const summarise = () => e.compress({ context: "<chat></chat>", source: "a long message that needs a summary ".repeat(20), merge: false }, new AbortController().signal);
    return { e, prints, pis, warnings, usage, summarise, counted };
  }

  it("no setting (host default pi): agy -p (no Hydrogen listed: the chat's model), logged as runner engine", async () => {
    const b = await engine({ compactor: SOL, setup: true });
    assert.equal(await b.summarise(), "agy summary");
    assert.deepEqual(b.prints, ["gemini-4-neon-medium"]);
    assert.deepEqual(b.pis, []);
    assert.equal(b.usage()[0].runner, "engine");
    assert.equal(b.usage()[0].model, "gemini-4-neon-medium");
    assert.deepEqual(b.e.compactorStatus(), { runner: "engine", why: "default", model: "gemini-4-neon-medium" });
  });

  // Bitzer, 17-18 Dec: 407 agy -p summaries (9.2M uncached tokens, 0.5% cached) although its profile names Sonnet.
  // CR1: and since 22 Dec not on pi (retired for Anthropic) but on agy -p's own Sonnet.
  it("no setting, the profile's own compactor (Sonnet): the summaries run on Sonnet through agy -p, never pi", async () => {
    const b = await engine({ compactor: SONNET }, { catalogue: () => parseAgyModels(CLAUDE_LIST) });
    assert.equal(await b.summarise(), "agy summary");
    assert.deepEqual(b.pis, []);
    assert.deepEqual(b.prints, ["claude-sonnet-5-5-medium"]);
    assert.equal(b.usage()[0].runner, "engine");
    assert.deepEqual(b.e.compactorStatus().runner, "engine");
  });

  it("compactorRunner engine: agy -p; pi: the host's pi with the compaction model", async () => {
    const own = await engine({ compactor: SOL, compactorRunner: "engine" });
    assert.equal(await own.summarise(), "agy summary");
    assert.equal(own.e.compactorStatus().why, "bot");
    const pi = await engine({ compactor: SOL, compactorRunner: "pi" });
    assert.equal(await pi.summarise(), "pi summary");
    assert.deepEqual(pi.pis, ["openai-codex/gpt-6.1-sol"]);
    assert.deepEqual(pi.prints, []);
    assert.equal(pi.usage()[0].runner, "pi");
  });

  // Bitzer's audit, 18 Dec: the summaries (9.2M of 10.2M uncached tokens) were only in compactor-usage.jsonl.
  it("a summary's usage goes to the provider (the app's ledger) with the engine and model it ran on", async () => {
    const own = await engine({ compactor: SOL, setup: true });
    await own.summarise();
    assert.deepEqual(
      own.counted.map((u) => ({ engine: u.engine, model: u.model, input: u.input, output: u.output, costUsd: u.costUsd })),
      [{ engine: "Antigravity", model: "gemini-4-neon-medium", input: 10, output: 2, costUsd: null }],
    );
    const pi = await engine({ compactor: SOL, compactorRunner: "pi" });
    await pi.summarise();
    assert.deepEqual(
      pi.counted.map((u) => ({ engine: u.engine, model: u.model, input: u.input, output: u.output, cacheRead: u.cacheRead, costUsd: u.costUsd })),
      [{ engine: "pi", model: "openai-codex/gpt-6.1-sol", input: 900, output: 40, cacheRead: 100, costUsd: 0.0042 }],
    );
  });

  it("pi failing falls back to Antigravity, and says so", async () => {
    const b = await engine({ compactor: SOL, compactorRunner: "pi" }, { pi: async () => ({ error: "not signed in" }) });
    assert.equal(await b.summarise(), "agy summary");
    assert.match(b.warnings.join("\n"), /pi compactor failed.*running on Antigravity/);
    assert.equal(b.usage()[0].runner, "engine");
    assert.equal(b.usage()[0].fallbackFrom, "pi");
  });
});
