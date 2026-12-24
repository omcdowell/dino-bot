/**
 * The host's summary setting in the bot files, the Edit sheet's RPCs and "Choose models" (LS1): a new bot follows it,
 * a bot's own choice stays, and `anthropic/claude-sonnet` is shown with the version it means now.
 *   npx tsx --test test/newest-sonnet-settings.test.ts
 */
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { useLatestSonnet } from "../server/cc/latest-sonnet";
import { importProvider } from "../server/import-owner";
import { BotFiles } from "../server/manage";
import { Onboarding } from "../server/onboarding";
import { readSettingsAt } from "../server/settings";
import { compactorAfterPick, compactorName, pickerCompactor } from "../shared/compactor";
import { botsCompactorRpc } from "../shared/manage-rpc";
import { setupModelsRpc } from "../shared/onboarding-rpc";

const TMP = join(import.meta.dirname, "..", ".test-tmp-nss");
rmSync(TMP, { recursive: true, force: true });
after(() => {
  useLatestSonnet(null);
  rmSync(TMP, { recursive: true, force: true });
});
useLatestSonnet({ candidates: async () => ["claude-sonnet-5-7", "claude-sonnet-5-6"], shown: () => "claude-sonnet-5-7" });

const NEWEST = { provider: "anthropic", model: "claude-sonnet", thinking: "medium" as const };
const OPUS = { provider: "anthropic", model: "claude-opus-5-6", thinking: "medium" as const };
const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));
let seq = 0;

function host(compaction: unknown, profiles: Record<string, unknown> = {}) {
  const home = join(TMP, `h${++seq}`);
  const root = join(home, "bots");
  const optchat = join(home, "optchat");
  mkdirSync(join(home, "pi"), { recursive: true });
  mkdirSync(root, { recursive: true });
  writeFileSync(join(home, "pi", "auth.json"), JSON.stringify({ "openai-codex": {} }));
  if (compaction) writeFileSync(join(root, ".settings.json"), JSON.stringify({ models: { bots: null, compaction, workers: OPUS } }));
  for (const [id, config] of Object.entries(profiles)) {
    mkdirSync(join(root, id), { recursive: true });
    mkdirSync(join(optchat, "profiles", id), { recursive: true });
    writeFileSync(join(root, id, ".optchat-profile"), `${id}\n`);
    writeFileSync(join(root, id, ".bot.json"), JSON.stringify({ name: id, chat: { provider: "optchat-cc/sonnet", setup: true } }));
    if (config) writeFileSync(join(optchat, "profiles", id, "config.json"), JSON.stringify(config));
  }
  const files = new BotFiles({ root, optchatHome: optchat, piAgentDir: join(home, "pi"), claudeCode: () => true });
  const config = (id: string) => join(optchat, "profiles", id, "config.json");
  return { home, root, optchat, files, config };
}

describe("bots follow the host's summary setting", () => {
  it("a new bot carries no copy of it; before setup chose one it gets its sign-in's, as before", async () => {
    const h = host(NEWEST);
    const { botId } = await h.files.create({ name: "Kit" });
    assert.deepEqual(read(h.config(botId)), { subagent: OPUS, setup: true });
    // A model that is not Claude is copied as before: pi in a plain terminal cannot see the host's setting.
    const sol = { provider: "openai-codex", model: "gpt-6.1-sol", thinking: "low" };
    const gpt = host(sol);
    assert.deepEqual(read(gpt.config((await gpt.files.create({ name: "Kit" })).botId)).compactor, sol);
    const fresh = host(null);
    const made = await fresh.files.create({ name: "Kit" });
    assert.equal(read(fresh.config(made.botId)).compactor.model, "gpt-6.1-sol");
  });

  it("bots.compactor: the host's, what it means now, and Claude Code as its runner on an engine of its own", async () => {
    const h = host(NEWEST, { kit: { subagent: OPUS }, own: { compactor: OPUS } });
    const c = await h.files.compactor("kit");
    assert.deepEqual([c.model, c.thinking, c.isDefault, c.compactorChosen, c.resolvedModel], ["claude-sonnet", "medium", true, true, "claude-sonnet-5-7"]);
    assert.equal(botsCompactorRpc.output.parse(c).resolvedModel, "claude-sonnet-5-7");
    const own = await h.files.compactor("own");
    assert.deepEqual([own.model, own.isDefault, own.resolvedModel], ["claude-opus-5-6", false, undefined]);
    const gpt = host({ provider: "openai-codex", model: "gpt-6.1-sol", thinking: "low" }, { kit: {} });
    assert.equal((await gpt.files.compactor("kit")).compactorChosen, false);
  });

  it("saving only the runner keeps a bot following; another model is its own choice", async () => {
    const h = host(NEWEST, { kit: { subagent: OPUS, setup: true } });
    await h.files.setCompactor("kit", NEWEST, "pi");
    assert.deepEqual(read(h.config("kit")), { subagent: OPUS, setup: true, compactorRunner: "pi" });
    await h.files.setCompactor("kit", OPUS);
    assert.deepEqual(read(h.config("kit")), { subagent: OPUS, compactorRunner: "pi", compactor: OPUS });
  });

  it("an import counts a following profile's provider as the host's", () => {
    const h = host(NEWEST, { kit: {}, own: { compactor: { provider: "openai-codex", model: "x", thinking: "low" } } });
    assert.equal(importProvider(join(h.optchat, "profiles", "kit"), join(h.root, ".settings.json")), "anthropic");
    assert.equal(importProvider(join(h.optchat, "profiles", "own"), join(h.root, ".settings.json")), "openai-codex");
  });
});

describe("Choose models", () => {
  const cc = async () => ({ models: [{ id: "sonnet", label: "Sonnet" }, { id: "opus", label: "Opus" }] as never, plan: "max" });
  const board = (h: ReturnType<typeof host>, claudeCode?: typeof cc) =>
    new Onboarding(readSettingsAt(h.root), h.root, { HOME: h.home, OPTCHAT_HOME: h.optchat }, claudeCode ? { claudeCode } : {});

  it("lists the newest Sonnet with its version, suggested and current for summaries; not without a Claude sign-in", async () => {
    const h = host({ provider: "claude-code", model: "sonnet", thinking: "medium" });
    const r = setupModelsRpc.output.parse(await board(h, cc).models(false));
    const newest = r.models.find((m) => m.provider === "anthropic" && m.id === "claude-sonnet");
    assert.deepEqual([newest?.name, newest?.latest, newest?.levels.includes("medium")], ["Sonnet (latest), now 5.7", "5.7", true]);
    assert.deepEqual([r.current.compaction, r.suggested.compaction], [NEWEST, NEWEST]);
    assert.equal(r.suggested.workers?.provider, "claude-code");
    assert.deepEqual((await board(h).models(false)).models, []);
  });

  it("is taken for summaries only; following bots stay without a copy, a bot with none at all still gets a config", async () => {
    const h = host(OPUS, { kit: { subagent: OPUS, setup: true }, bare: null, own: { compactor: OPUS } });
    const ob = board(h, cc);
    const bots = { provider: "claude-code", model: "opus", thinking: "medium" };
    await ob.apply({ models: { bots, compaction: NEWEST, workers: bots } });
    assert.deepEqual(read(join(h.root, ".settings.json")).models.compaction, NEWEST);
    assert.equal(read(h.config("kit")).compactor, undefined);
    assert.deepEqual(read(h.config("bare")), { subagent: { ...OPUS, model: "claude-opus" }, setup: true });
    assert.deepEqual(read(h.config("own")).compactor, OPUS);
    await assert.rejects(ob.apply({ models: { bots: NEWEST, compaction: NEWEST, workers: bots } }), /summaries/);
  });
});

describe("the Edit sheet's words", () => {
  const loaded = { ...NEWEST, resolvedModel: "claude-sonnet-5-7" };
  it("names the newest Sonnet with its version, any other model as before", () => {
    assert.equal(compactorName(loaded), "Sonnet (latest), now 5.7");
    assert.equal(compactorName(NEWEST), "Sonnet (latest)");
    assert.equal(compactorName(OPUS), "claude-opus-5-6");
  });
  it("the picker gets the exact model; a new effort keeps 'latest', another model or the same one picked is exact", () => {
    assert.equal(pickerCompactor(loaded), "anthropic/claude-sonnet-5-7");
    assert.deepEqual(compactorAfterPick(loaded, "anthropic/claude-sonnet-5-7", "high"), { ...loaded, thinking: "high" });
    assert.deepEqual(compactorAfterPick(loaded, "anthropic/claude-sonnet-5-7", "medium"), { ...NEWEST, model: "claude-sonnet-5-7" });
    assert.deepEqual(compactorAfterPick(loaded, "anthropic/claude-opus-5-6", "medium"), OPUS);
  });
});
