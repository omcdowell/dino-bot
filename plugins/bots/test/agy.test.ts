/**
 * The Antigravity engine (server/agy/): agy's model list and slugs, the picker's models, readable turn errors, the
 * quota card's mapping, the engine's memory over a fake `agy acp` (view first, the turn logged, summaries through the
 * one-shot completion, a restart), the Edit sheet's engine switch (.bot.json `chat`), and the engine table entry.
 */
import { strict as assert } from "node:assert";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { agyEnv, agySlug, classify, findAgy, parseAgyModels, agyPrint, AgyError } from "../server/agy/cli";
import { AgyEngine, AgyHost, agyAcpArgs, agyAsksPermissions, uploadPaths, type AgyEngineOptions } from "../server/agy/engine";
import { createAgyProvider, agyTurnError, pickerModels, splitModel, streamedText, undeliveredText } from "../server/agy/provider";
import { EngineError, type EngineEvent } from "../server/engine/contract";
import { createAgyUsageSource, usageReport } from "../server/agy/usage-source";
import { acpSession, modelPick } from "../server/engine/acp/session";
import { blockers, capsMismatch } from "../server/engine/contract";
import { AGY_CAPS, AGY_PROVIDER_ID, engineById, engineOfProvider, readChatSetting, writeChatSetting } from "../shared/engines";
import { BotFiles } from "../server/manage";
import { chatOfPick, pickChanged, pickOfChat } from "../shared/engine-menu";
import { FakeAgent, TEST_TIMEOUTS, until } from "./acp-fake-agent";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";

const TMP = join(import.meta.dirname, "..", ".test-tmp-agy");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const cleanup: Array<() => Promise<unknown>> = [];
after(async () => {
  for (const c of cleanup.reverse()) await c().catch(() => {});
  rmSync(TMP, { recursive: true, force: true });
});

const MODELS = [
  "gemini-4-neon-low\tGemini 4 Neon (Low)",
  "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
  "gemini-4-neon-high\tGemini 4 Neon (High)",
  "gemini-4-flash\tGemini 4 Flash",
  "some banner line",
  "",
].join("\n");

describe("agy models", () => {
  it("combined slugs become one model with its thinking levels; a slug without a level stays a model", () => {
    const list = parseAgyModels(MODELS);
    assert.deepEqual(list, [
      { id: "gemini-4-neon", label: "Gemini 4 Neon", levels: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }] },
      { id: "gemini-4-flash", label: "Gemini 4 Flash", levels: [] },
    ]);
    assert.equal(agySlug("gemini-4-neon", "high", list), "gemini-4-neon-high");
    assert.equal(agySlug("gemini-4-neon", undefined, list), "gemini-4-neon-medium");
    assert.equal(agySlug("gemini-4-flash", "high", list), "gemini-4-flash");
    assert.equal(agySlug(undefined, "high", list), undefined);
  });
  it("the picker lists each model once, thinking levels as options (medium by default), slugs as aliases", () => {
    const list = parseAgyModels(MODELS);
    const p = pickerModels(list, "gone-model");
    assert.equal(p.length, 3);
    assert.deepEqual(p[0]!.thinkingOptions?.map((o) => o.id), ["low", "medium", "high"]);
    assert.equal(p[0]!.defaultThinkingOptionId, "medium");
    assert.deepEqual(p[0]!.aliases, ["gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high"]);
    assert.equal(p[2]!.id, "gone-model");
  });
  it("a combined slug picked anywhere splits into model and level; the chosen level wins", () => {
    const list = parseAgyModels(MODELS);
    assert.deepEqual(splitModel("gemini-4-neon-high", undefined, list), { model: "gemini-4-neon", effort: "high" });
    assert.deepEqual(splitModel("gemini-4-neon-high", "low", list), { model: "gemini-4-neon", effort: "low" });
    assert.deepEqual(splitModel("gemini-4-neon", "medium", list), { model: "gemini-4-neon", effort: "medium" });
    assert.deepEqual(modelPick("gemini-4-neon-medium", ["gemini-4-neon"], ["low", "medium"]), { model: "gemini-4-neon", effort: "medium" });
    assert.equal(modelPick("other-medium", ["gemini-4-neon"], ["medium"]), null);
  });
});

describe("agy CLI", () => {
  it("every agy child gets the file token store and no self-update", () => {
    const env = agyEnv({ PATH: "/bin" });
    assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "true");
    assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
  });
  it("finds agy by AGY_BIN, then its own install folder (a systemd PATH lacks it), then PATH; none: null", () => {
    const home = join(TMP, "home");
    const own = join(home, ".local", "bin");
    mkdirSync(own, { recursive: true });
    assert.equal(findAgy({ HOME: home, PATH: "" }), null);
    writeFileSync(join(own, "agy"), "#!/bin/sh\n");
    chmodSync(join(own, "agy"), 0o755);
    assert.equal(findAgy({ HOME: home, PATH: "" }), join(own, "agy"));
    assert.equal(findAgy({ HOME: home, PATH: "", AGY_BIN: join(TMP, "nope") }), null);
  });
  it("reads agy's words: sign-in, quota, missing", () => {
    assert.equal(classify("Error: not authenticated, please sign in"), "auth");
    assert.equal(classify("RESOURCE_EXHAUSTED: quota exceeded"), "quota");
    assert.equal(classify("spawn agy ENOENT"), "missing");
    assert.equal(classify("model overloaded"), "other");
  });
  it("agy -p: the prompt as an argument, JSON out, slash commands off; a failure status rejects with its kind", async () => {
    const bin = join(TMP, "fake-agy");
    const argsFile = join(TMP, "fake-agy.args");
    writeFileSync(
      bin,
      `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\nif [ "$FAKE_FAIL" = 1 ]; then echo '{"status":"ERROR","error":"quota exceeded"}'; else echo '{"status":"SUCCESS","response":"a line","usage":{"input_tokens":10,"cache_read_tokens":4,"output_tokens":3}}'; fi\n`,
    );
    chmodSync(bin, 0o755);
    const env = { PATH: process.env.PATH, HOME: TMP, AGY_BIN: bin };
    const r = await agyPrint({ prompt: "summarise <x>", model: "gemini-4-neon-medium", cwd: join(TMP, "print"), env });
    assert.equal(r.text, "a line");
    assert.equal(r.result.usage?.cache_read_tokens, 4);
    const args = readFileSync(argsFile, "utf8").split("\n");
    assert.ok(args.includes("--disable-slash-commands") && args.includes("summarise <x>") && args.includes("gemini-4-neon-medium"));
    await assert.rejects(agyPrint({ prompt: "x", cwd: join(TMP, "print"), env: { ...env, FAKE_FAIL: "1" } }), (e: unknown) => e instanceof AgyError && e.kind === "quota");
  });
});

describe("readable chat errors", () => {
  const end = (kind: "auth" | "rate-limit" | "unavailable" | "engine", message: string) => agyTurnError({ type: "turn.end", turn: "t", reason: "error", error: { kind, message } });
  it("says what to do for a sign-in, the quota, a missing agy and an executor error", () => {
    assert.match(end("auth", "401"), /sign-in expired.*agy.*sign in again/);
    assert.match(end("rate-limit", "RESOURCE_EXHAUSTED"), /quota is used up.*usage card/);
    assert.match(end("unavailable", "spawn agy ENOENT"), /not installed.*AGY_BIN/);
    assert.equal(end("engine", "agent executor error: overloaded"), "Antigravity: ⚠ agent executor error: overloaded");
  });
  it("reads a generic failure's words: a signed-out agy that dies at start, a quota said as an executor error", () => {
    assert.match(end("unavailable", "agy did not start (closed): Error: not signed in. Run agy to sign in."), /sign-in expired.*sign in again/);
    assert.match(end("engine", "agent executor error: RESOURCE_EXHAUSTED: quota exceeded for this model"), /quota is used up.*usage card/);
    assert.match(end("unavailable", "agy exited during the turn: spawn agy ENOENT"), /not installed.*AGY_BIN/);
    assert.match(end("unavailable", "agy exited during the turn: killed"), /^Antigravity stopped during this turn: agy exited/);
  });
  it("a ⚠ line still streaming is held back, so an executor error is not shown as the reply first", () => {
    assert.equal(streamedText("⚠ agent executor err", false), "");
    assert.equal(streamedText("Here you go.\n⚠ agent executor error: overloaded\n", false), "Here you go.");
    // A ⚠ line the reply goes on from is the reply's; the final text is always whole.
    assert.equal(streamedText("Note:\n⚠ careful\nnext", false), "Note:\n⚠ careful\nnext");
    assert.equal(streamedText("Note:\n⚠ careful", true), "Note:\n⚠ careful");
    assert.equal(streamedText("plain", false), "plain");
  });
  it("a message agy never took says why in the same words", () => {
    assert.match(undeliveredText(new EngineError("unavailable", "agy did not start (closed): Error: You are not logged in.")), /sign-in expired.*sign in again/);
    assert.match(undeliveredText(new EngineError("unavailable", "spawn agy ENOENT")), /not installed.*AGY_BIN/);
    assert.equal(undeliveredText(new EngineError("engine", "the engine session is closed")), "the engine session is closed");
  });
});

describe("quota card", () => {
  const usage = (groups: unknown) => JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups } } });
  it("maps agy's buckets to windows; an unused window's epoch reset is no reset", () => {
    const r = usageReport(
      usage([
        {
          name: "Gemini models",
          buckets: [
            { id: "g5", name: "5h Limit Remaining", window: "5h", remaining_fraction: 0.75, reset_time: "1970-01-01T00:00:00Z" },
            { id: "gw", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.5, reset_time: "2026-12-10T00:00:00Z" },
          ],
        },
      ]),
    );
    assert.equal(r.status, "available");
    if (r.status !== "available") return;
    assert.deepEqual(r.windows.map((w) => [w.id, w.label, w.usedPct, w.resetsAt]), [
      ["g5", "Gemini · 5h", 25, null],
      ["gw", "Gemini · Weekly", 50, "2026-12-10T00:00:00Z"],
    ]);
  });
  it("a failed answer: sign-in words become the sign-in hint; nothing to show is no quota", () => {
    assert.throws(() => usageReport(JSON.stringify({ status: "ERROR", error: "not authenticated" })), /sign-in expired/);
    assert.equal(usageReport(usage([])).status, "unavailable");
  });
  it("refreshes only on request, and only for bots on Antigravity in the bots folder", async () => {
    let calls = 0;
    const src = createAgyUsageSource({ botsRoot: "/srv/bots", usage: async () => (calls++, usage([{ name: "M", buckets: [{ id: "a", name: "A", window: "5h", remaining_fraction: 1 }] }])) });
    assert.equal(src.refresh, "manual");
    const scope = (provider: string, cwd: string) => ({ kind: "session" as const, provider, env: { PASEO_AGENT_CWD: cwd } });
    assert.equal((await src.discover(scope(AGY_PROVIDER_ID, "/srv/bots/kit") as never)).length, 1);
    assert.equal((await src.discover(scope("optchat-cc", "/srv/bots/kit") as never)).length, 0);
    assert.equal((await src.discover(scope(AGY_PROVIDER_ID, "/elsewhere/kit") as never)).length, 0);
    // The Usage sheet asks with no agent (scope "global"): the card is there while a bot in the folder is on Antigravity.
    const root = join(TMP, "usage-bots");
    const bot = (name: string, chat: unknown) => (mkdirSync(join(root, name), { recursive: true }), writeFileSync(join(root, name, ".bot.json"), JSON.stringify({ chat })));
    const global = createAgyUsageSource({ botsRoot: root, usage: async () => (calls++, "") });
    bot("cc", { engine: "claude-code", model: "opus" });
    assert.equal((await global.discover({ kind: "global" } as never)).length, 0);
    bot("gem", { engine: "antigravity", model: "gemini-4-neon" });
    assert.deepEqual((await global.discover({ kind: "global" } as never)).map((a) => (a as { input: unknown }).input), [{ bot: "gem" }]);
    assert.equal(calls, 0, "discovering never asks agy");
    assert.equal((await src.fetch({ bot: "kit" })).status, "available");
    assert.equal(calls, 1);
  });
});

describe("engine table", () => {
  it("Antigravity is an engine with its own provider, a model optional, caps that can host OptChat", () => {
    const e = engineById("antigravity")!;
    assert.equal(e.provider, AGY_PROVIDER_ID);
    assert.equal(engineOfProvider(`${AGY_PROVIDER_ID}/gemini-4-neon`)?.id, "antigravity");
    assert.deepEqual(blockers(AGY_CAPS), []);
    assert.equal(AGY_CAPS.complete, true);
    assert.deepEqual(readChatSetting({ engine: "antigravity", model: "gemini-4-neon", thinkingOptionId: "medium" }), { provider: "optchat-agy/gemini-4-neon", thinkingOptionId: "medium" });
    assert.deepEqual(writeChatSetting({ provider: "optchat-agy/gemini-4-neon", thinkingOptionId: "medium" }), { engine: "antigravity", model: "gemini-4-neon", thinkingOptionId: "medium", provider: "optchat-agy/gemini-4-neon" });
  });
});

describe("Edit bot: engine and model", () => {
  it("the sheet's pick, from and to the saved chat", () => {
    assert.deepEqual(pickOfChat({ provider: "optchat-agy/gemini-4-neon", thinkingOptionId: "high" }), { provider: "optchat-agy", model: { modelId: "gemini-4-neon", thinkingId: "high" } });
    assert.equal(pickOfChat(null), null);
    assert.deepEqual(chatOfPick({ provider: "optchat-agy", model: { modelId: "gemini-4-neon", thinkingId: "medium" } }), { provider: "optchat-agy/gemini-4-neon", thinkingOptionId: "medium" });
    // A bare engine (its own default model) may be picked without a model; pi needs one.
    assert.deepEqual(chatOfPick({ provider: "optchat-agy", model: null }), { provider: "optchat-agy" });
    assert.equal(chatOfPick({ provider: "optchat", model: null }), undefined);
    const saved = { provider: "optchat-cc/opus", thinkingOptionId: "high" };
    assert.equal(pickChanged(saved, { provider: "optchat-cc", model: { modelId: "opus", thinkingId: "high" } }), false);
    assert.equal(pickChanged(saved, { provider: "optchat-agy", model: { modelId: "gemini-4-neon", thinkingId: "medium" } }), true);
    assert.equal(pickChanged(saved, { provider: "optchat", model: null }), false);
  });
  it("setChat writes .bot.json `chat` and keeps the one it replaced as `chatBefore` (the rollback)", async () => {
    const root = join(TMP, "bots");
    mkdirSync(join(root, "kit"), { recursive: true });
    writeFileSync(join(root, "kit", ".optchat-profile"), "kit\n");
    writeFileSync(join(root, "kit", ".bot.json"), JSON.stringify({ name: "Kit", chat: { engine: "claude-code", model: "opus", provider: "optchat-cc/opus" } }));
    const files = new BotFiles({ root, optchatHome: join(TMP, "optchat") } as never);
    assert.deepEqual(await files.chat("kit"), { provider: "optchat-cc/opus" });
    assert.equal(await files.setChat("kit", { provider: "optchat-agy/gemini-4-neon", thinkingOptionId: "medium" }), true);
    const meta = JSON.parse(readFileSync(join(root, "kit", ".bot.json"), "utf8"));
    assert.equal(meta.name, "Kit");
    assert.deepEqual(meta.chat, { engine: "antigravity", model: "gemini-4-neon", thinkingOptionId: "medium", provider: "optchat-agy/gemini-4-neon" });
    assert.deepEqual(meta.chatBefore, { engine: "claude-code", model: "opus", provider: "optchat-cc/opus" });
    assert.equal(await files.setChat("kit", { provider: "optchat-agy/gemini-4-neon", thinkingOptionId: "medium" }), false, "the same pick changes nothing");
    await assert.rejects(files.setChat("kit", { provider: "nobody/x" }));
  });
});

describe("AgyEngine over a fake agy acp", () => {
  let k = 0;
  /** What the engine would have run (`agy` and its arguments) before the fake agent replaces them. */
  let spawned: Array<{ command: string; args: string[] }> = [];
  async function engine(prints: Array<{ prompt: string; model?: string; cwd: string }> = [], agentOptions: ConstructorParameters<typeof FakeAgent>[0] = {}, extra: AgyEngineOptions = {}) {
    spawned = [];
    const agent = await new FakeAgent(agentOptions).listen();
    cleanup.push(() => agent.close());
    const root = join(TMP, `e${++k}`);
    const profile = join(root, "p");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "config.json"), JSON.stringify({}));
    const host = new AgyHost(join(root, "agy"));
    cleanup.push(() => host.close());
    const open = () =>
      host.engine("kit", profile, {
        env: { ...process.env, DINOBOT_USER: "Owner", DINOBOT_AGY_ASK_PERMISSIONS: "" },
        catalogue: () => parseAgyModels(MODELS),
        acp: (o) => (spawned.push({ command: o.command, args: o.args }), acpSession({ ...o, ...agent.sessionOptions(), timeouts: TEST_TIMEOUTS })),
        ...extra,
        print: async (o) => {
          prints.push(o);
          return { text: "the summary", result: { status: "SUCCESS", response: "the summary", usage: { input_tokens: 100, cache_read_tokens: 60, output_tokens: 5 } } };
        },
      });
    const e = await open();
    e.resume();
    return { agent, e, host, profile, open };
  }
  const text = (p: { blocks: Array<{ text?: string }> }) => p.blocks.map((b) => b.text ?? "").join("\n");

  it("each turn's prompt is the memory's view first, then the message; the turn goes into the memory's log", async () => {
    const { agent, e } = await engine();
    await e.session.send({ id: "m1", parts: [{ type: "text", text: "remember the word heron" }] });
    await until(() => agent.prompts.length === 1, "the first prompt");
    await agent.say(["Noted: heron."]);
    await agent.finish();
    await until(() => e.quiet(), "the first turn's end");
    await e.session.send({ id: "m2", parts: [{ type: "text", text: "which word?" }] });
    await until(() => agent.prompts.length === 2, "the second prompt");
    const second = text(agent.prompts[1]!);
    const view = second.indexOf("<chat>");
    assert.ok(view >= 0, "the view is in the prompt");
    assert.ok(view < second.indexOf("which word?"), "the view comes before the message");
    assert.match(second.slice(view, second.indexOf("which word?")), /heron/, "the last turn is in the view");
    assert.notEqual(agent.prompts[0]!.sessionId, agent.prompts[1]!.sessionId, "a new agy session per turn");
    // Live run, 3 Dec: the memory's MCP server was started by the view, after session/new, so the first turn after a
    // (re)start had no zoom or search_memory. Every session, the first included, names it.
    assert.equal(agent.newSessions.length, 2);
    for (const p of agent.newSessions) assert.deepEqual((p.mcpServers as Array<{ name: string }>).map((m) => m.name), ["optchat"], "the memory's tools in every session");
    await agent.finish();
    await until(() => e.quiet(), "the second turn's end");
  });

  // Live, 17 Dec: Bitzer's chat moved to a new id (bots.new-chat); the running `agy acp` kept the old PASEO_AGENT_ID, so
  // bot-dm from its tools failed ("caller agent … is not a bot") until the plugin restarted.
  it("a chat id that changes reaches agy's tools from the next turn on, never cutting the running one", async () => {
    const env = (id: string) => ({ ...process.env, DINOBOT_USER: "Owner", DINOBOT_AGY_ASK_PERMISSIONS: "", PASEO_AGENT_ID: id }) as NodeJS.ProcessEnv;
    const { agent, e, host, profile } = await engine([], {}, { env: env("chat-old") });
    await e.session.send({ id: "m1", parts: [{ type: "text", text: "hi" }] });
    await until(() => agent.prompts.length === 1, "the first prompt");
    const first = agent.latest();
    assert.equal(first.agentId, "chat-old");
    // The bot's chat is now another one (the provider opens the engine with that chat's env) while the turn runs.
    assert.equal(await host.engine("kit", profile, { env: env("chat-new") }), e, "the same engine");
    await agent.say(["hello"]);
    await agent.finish();
    await until(() => e.quiet(), "the first turn's end");
    assert.equal(first.exited, false, "the running turn's agy was not cut");
    assert.equal(agent.conns.length, 1);
    await e.session.send({ id: "m2", parts: [{ type: "text", text: "dm someone" }] });
    await until(() => agent.prompts.length === 2, "the second prompt");
    assert.equal(agent.latest().agentId, "chat-new", "the next turn's agy (and bot-dm under it) has the new chat id");
    await until(() => first.exited, "the old agy process stopped");
    await agent.finish();
    await until(() => e.quiet(), "the second turn's end");
  });

  // Live run, 4 Dec: agy's prompt had the view and the message only. The system prompt says the previous exchange may
  // follow </chat> (as Claude Code and pi send it), so with only its last answer's summary the model zoomed for it
  // before every follow-up ("what is waiting on me?" 3/3 zoomed on agy, 0/3 on Claude Code).
  it("the previous exchange follows the view in full: the last request and answer, after </chat>, before the message", async () => {
    const { agent, e, profile } = await engine();
    const answer = "Waiting on you:\n1. Renew the certificate 'Release 2026'.\n2. Pay invoice INV-3381.";
    await e.session.send({ id: "m1", parts: [{ type: "text", text: "what is open for the release?" }] });
    await until(() => agent.prompts.length === 1, "the first prompt");
    assert.doesNotMatch(text(agent.prompts[0]!), /<previous_exchange>/, "no exchange before the first turn");
    await agent.say(["Checking the log."]);
    await agent.tool("t1", "run_command", { output: "ok" });
    await agent.say([answer]);
    await agent.finish();
    await until(() => e.quiet(), "the first turn's end");
    await e.session.send({ id: "m2", parts: [{ type: "text", text: "what is waiting on me?" }] });
    await until(() => agent.prompts.length === 2, "the second prompt");
    const second = text(agent.prompts[1]!);
    const end = second.indexOf("</chat>");
    const ex = second.indexOf("<previous_exchange>");
    assert.ok(end >= 0 && ex > end, "the exchange comes after the view");
    assert.ok(second.indexOf("what is waiting on me?", ex) > second.indexOf("</previous_exchange>"), "and before the message");
    const block = second.slice(ex, second.indexOf("</previous_exchange>"));
    assert.ok(block.includes("<request>\nwhat is open for the release?\n</request>"), "the request in full");
    assert.ok(block.includes(`<answer>\n${answer}\n</answer>`), "the final answer in full");
    assert.doesNotMatch(block, /Checking the log|run_command/, "no commentary or tool output");
    await agent.say(["Two things."]);
    await agent.finish();
    await until(() => e.quiet(), "the second turn's end");

    // Off in the profile's settings: the view alone.
    writeFileSync(join(profile, "config.json"), JSON.stringify({ previousExchange: false }));
    await e.session.send({ id: "m3", parts: [{ type: "text", text: "thanks" }] });
    await until(() => agent.prompts.length === 3, "the third prompt");
    assert.doesNotMatch(text(agent.prompts[2]!), /<previous_exchange>/, "off: no exchange");
    await agent.tool("t2", "run_command", { output: "done" });
    await agent.finish();
    await until(() => e.quiet(), "the third turn's end");

    // A turn that ended on a tool has no final answer: no exchange.
    writeFileSync(join(profile, "config.json"), JSON.stringify({}));
    await e.session.send({ id: "m4", parts: [{ type: "text", text: "and now?" }] });
    await until(() => agent.prompts.length === 4, "the fourth prompt");
    assert.doesNotMatch(text(agent.prompts[3]!), /<previous_exchange>/, "ended on a tool: no exchange");
    await agent.say(["x".repeat(2000)]);
    await agent.finish();
    await until(() => e.quiet(), "the fourth turn's end");

    // Over the limit (1 KB here): left out, the summaries and zoom cover it.
    writeFileSync(join(profile, "config.json"), JSON.stringify({ previousExchangeKB: 1 }));
    await e.session.send({ id: "m5", parts: [{ type: "text", text: "short?" }] });
    await until(() => agent.prompts.length === 5, "the fifth prompt");
    assert.doesNotMatch(text(agent.prompts[4]!), /<previous_exchange>/, "over the limit: no exchange");
    await agent.finish();
    await until(() => e.quiet(), "the fifth turn's end");
  });

  it("the previous exchange survives a daemon restart: it is read from the memory's log", async () => {
    const { agent, e, host, open } = await engine();
    await e.session.send({ id: "m1", parts: [{ type: "text", text: "the code is 4417, keep it" }] });
    await until(() => agent.prompts.length === 1, "the first prompt");
    await agent.say(["Kept: 4417."]);
    await agent.finish();
    await until(() => e.quiet(), "the first turn's end");
    await host.close();
    const again = await open();
    again.resume();
    await again.session.send({ id: "m2", parts: [{ type: "text", text: "the code?" }] });
    await until(() => agent.prompts.length === 2, "the prompt after the restart");
    const second = text(agent.prompts[1]!);
    assert.ok(second.includes("<request>\nthe code is 4417, keep it\n</request>\n<answer>\nKept: 4417.\n</answer>"), second.slice(second.indexOf("</chat>")));
    await agent.finish();
    await until(() => again.quiet(), "the second turn's end");
  });

  // AS2 (10 Dec): Hydrogen, agy's cheapest Gemini 4, on low, whatever the chat's model or level.
  it("summaries run on gemini-4-hydrogen-low when the account lists it, whatever the chat's model and level", async () => {
    const prints: Array<{ prompt: string; model?: string; cwd: string }> = [];
    const listed = `${MODELS}gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n`;
    const { e } = await engine(prints, {}, { catalogue: () => parseAgyModels(listed) });
    e.setRun({ model: "gemini-4-neon", effort: "high" });
    const line = await e.compress({ context: "<chat></chat>", source: "a long message that needs a summary ".repeat(20), merge: false }, new AbortController().signal);
    assert.equal(line, "the summary");
    assert.equal(prints[0]!.model, "gemini-4-hydrogen-low");
    e.setRun({ model: "gemini-4-flash" });
    assert.equal(e.summaryModel(), "gemini-4-hydrogen-low", "a model without levels: still Hydrogen");
    e.setRun({});
    assert.equal(e.summaryModel(), "gemini-4-hydrogen-low", "a bare chat (agy's default model): still Hydrogen");
    e.setRun({ model: "gemini-4-hydrogen", effort: "xhigh" });
    assert.equal(e.summaryModel(), "gemini-4-hydrogen-low", "a Hydrogen chat on another level: low for summaries");
    assert.match(prints[0]!.cwd, /agy-summaries$/);
  });

  it("summaries without Hydrogen in the list: the chat's model at its lowest level; no list yet: the chat's model", async () => {
    let list: ReturnType<typeof parseAgyModels> | null = parseAgyModels("gemini-4-hydrogen\tGemini 4 Hydrogen\n");
    const { e } = await engine([], {}, { catalogue: () => list });
    e.setRun({ model: "gemini-4-neon" });
    assert.equal(e.summaryModel(), "gemini-4-hydrogen", "Hydrogen listed without levels: its own slug");
    list = null;
    assert.equal(e.summaryModel(), "gemini-4-neon", "no catalogue yet: the chat's model, as before");
  });

  // Live run, 4 Dec: summaries ran at the chat's level (medium); thinking was 93% of their output, for one short line.
  it("without Hydrogen in the list, summaries run on the chat's model at its lowest level, whatever the chat's, text only", async () => {
    const prints: Array<{ prompt: string; model?: string; cwd: string }> = [];
    const { e } = await engine(prints);
    e.setRun({ model: "gemini-4-neon", effort: "high" });
    const line = await e.compress({ context: "<chat></chat>", source: "a long message that needs a summary ".repeat(20), merge: false }, new AbortController().signal);
    assert.equal(line, "the summary");
    assert.equal(prints.length, 1);
    assert.equal(prints[0]!.model, "gemini-4-neon-low");
    assert.equal(e.summaryModel(), "gemini-4-neon-low");
    e.setRun({ model: "gemini-4-flash" });
    assert.equal(e.summaryModel(), "gemini-4-flash", "a model without levels: its own slug");
    assert.match(prints[0]!.prompt, /text only/i);
    assert.match(prints[0]!.cwd, /agy-summaries$/);
  });

  it("a daemon restart mid-turn: the message is logged unanswered once, the memory kept; the next turn's view has both", async () => {
    const { agent, e, host, open } = await engine();
    await e.session.send({ id: "m1", parts: [{ type: "text", text: "first: the code is 4417" }] });
    await until(() => agent.prompts.length === 1, "the first prompt");
    await agent.say(["Got it."]);
    await agent.finish();
    await until(() => e.quiet(), "the first turn's end");
    await e.session.send({ id: "m2", parts: [{ type: "text", text: "second, cut off by a restart" }] });
    await until(() => agent.prompts.length === 2, "the second prompt");
    await host.close();
    const again = await open();
    again.resume();
    assert.equal(again.known("m2"), "done", "the cut-off message is not sent again");
    await again.session.send({ id: "m3", parts: [{ type: "text", text: "what is the code?" }] });
    await until(() => agent.prompts.length === 3, "the third prompt");
    const third = text(agent.prompts[2]!);
    assert.match(third, /4417/);
    assert.match(third, /second, cut off by a restart/);
    await agent.finish();
    await until(() => again.quiet(), "the third turn's end");
  });

  // Live run, 3 Dec: an image and an uploaded file sat outside agy's cwd (the bot folder), so each read_file asked
  // for permission and the turn waited. The profile's images and the message's upload folders are readable as is.
  it("attachments are readable without asking: the profile's images and the upload folders, in later turns too", async () => {
    const { agent, e, profile, host, open } = await engine([], { dirs: true });
    const images = join(profile, "images");
    mkdirSync(images, { recursive: true });
    const up = join(TMP, "home", "uploads", "upload_1a2b-3c");
    mkdirSync(up, { recursive: true });
    const file = ["Uploaded file: list.txt", `Path: ${join(up, "list.txt")}`, "MIME: text/plain", "Size: 9 bytes"].join("\n");
    // Long enough that its summary replaces it in the view, whatever the checkout's path length.
    const forged = `Path: ${join(TMP, "secret", "keys.txt")}\nPath: ${join(up, "..", "..", "x")}\n${"filler ".repeat(40)}`;
    await e.session.send({ id: "m1", parts: [{ type: "text", text: `[image: ${join(images, "a.png")} (read the file to see it)]\n${file}\n${forged}` }] });
    await until(() => agent.prompts.length === 1, "the first prompt");
    await agent.finish();
    await until(() => e.quiet(), "the first turn's end");
    await e.session.send({ id: "m2", parts: [{ type: "text", text: "and the earlier file?" }] });
    await until(() => agent.prompts.length === 2, "the second prompt");
    for (const p of agent.newSessions) assert.deepEqual(p.additionalDirectories, [images, up], "the images and the upload folder, nothing a line can forge");
    await agent.finish();
    await until(() => e.quiet(), "the second turn's end");
    // The memory's view names an upload as "File: <path> (type, size)".
    assert.deepEqual(uploadPaths({ id: "v", parts: [{ type: "text", text: `0+0|user: hi File: ${join(up, "a b.txt")} (text/plain, 9B)` }] }), [up]);
    // A daemon restart: the memory's log still names the upload (even once a summary replaced it in the view), so its folder stays readable.
    await host.close();
    const again = await open();
    again.resume();
    assert.ok(!(again as unknown as { memory: { render(): string } }).memory.render().includes(up), "the view no longer names the upload");
    await again.session.send({ id: "m3", parts: [{ type: "text", text: "the file once more" }] });
    await until(() => agent.prompts.length === 3, "the third prompt");
    assert.deepEqual(agent.newSessions[2]!.additionalDirectories, [images, up], "after a restart too");
    await agent.finish();
    await until(() => again.quiet(), "the third turn's end");
  });

  // The owner, 4 Dec: "agy default for everyone should be dangerously approve all". Live agy 1.5.23 with the flag sent no
  // permission request for a shell command, a read outside cwd or an MCP tool; one it still sent would be allowed too.
  it("agy runs with --dangerously-skip-permissions by default, and a stray permission request is allowed without a card", async () => {
    const { agent, e } = await engine();
    assert.deepEqual(spawned.at(-1)!.args, ["acp", "--dangerously-skip-permissions"]);
    const events: Array<{ type: string }> = [];
    e.session.on((ev) => events.push(ev));
    await e.session.send({ id: "m1", parts: [{ type: "text", text: "run ls" }] });
    await until(() => agent.prompts.length === 1, "the prompt");
    assert.deepEqual(await agent.ask("run_command", { CommandLine: "ls" }), { allow: true });
    assert.ok(!events.some((ev) => ev.type === "permission"), "no card");
    await agent.finish();
    await until(() => e.quiet(), "the turn's end");
  });

  it("DINOBOT_AGY_ASK_PERMISSIONS=1 omits the flag and keeps the permission cards", async () => {
    const { agent, e } = await engine([], {}, { env: { ...process.env, DINOBOT_USER: "Owner", DINOBOT_AGY_ASK_PERMISSIONS: "1" } });
    assert.deepEqual(spawned.at(-1)!.args, ["acp"]);
    const events: Array<{ type: string; id?: string; tool?: string }> = [];
    e.session.on((ev) => events.push(ev as (typeof events)[number]));
    await e.session.send({ id: "m1", parts: [{ type: "text", text: "run ls" }] });
    await until(() => agent.prompts.length === 1, "the prompt");
    const asked = agent.ask("run_command", { CommandLine: "ls" });
    await until(() => events.some((ev) => ev.type === "permission"), "the card");
    const card = events.find((ev) => ev.type === "permission")!;
    assert.equal(card.tool, "run_command");
    await e.session.permission!(card.id!, { allow: false, message: "no" });
    assert.deepEqual(await asked, { allow: false });
    // The memory's own tools still go without a card.
    assert.deepEqual(await agent.ask("optchat.zoom", {}), { allow: true });
    assert.equal(events.filter((ev) => ev.type === "permission").length, 1);
    await agent.finish();
    await until(() => e.quiet(), "the turn's end");
  });

  it("the permission setting: askPermissions wins over the env; the env takes 1/true/yes; default auto-approve", () => {
    assert.equal(agyAsksPermissions({ env: {} }), false);
    assert.equal(agyAsksPermissions({ env: { DINOBOT_AGY_ASK_PERMISSIONS: "1" } }), true);
    assert.equal(agyAsksPermissions({ env: { DINOBOT_AGY_ASK_PERMISSIONS: "true" } }), true);
    assert.equal(agyAsksPermissions({ env: { DINOBOT_AGY_ASK_PERMISSIONS: "0" } }), false);
    assert.equal(agyAsksPermissions({ env: { DINOBOT_AGY_ASK_PERMISSIONS: "1" }, askPermissions: false }), false);
    assert.equal(agyAsksPermissions({ env: {}, askPermissions: true }), true);
    assert.deepEqual(agyAcpArgs(false), ["acp", "--dangerously-skip-permissions"]);
    assert.deepEqual(agyAcpArgs(true), ["acp"]);
  });

  it("an agent that does not offer additionalDirectories is not sent them", async () => {
    const { agent, e } = await engine();
    await e.session.send({ id: "m1", parts: [{ type: "text", text: "hi" }] });
    await until(() => agent.prompts.length === 1, "the prompt");
    assert.equal(agent.newSessions[0]!.additionalDirectories, undefined);
    await agent.finish();
    await until(() => e.quiet(), "the turn's end");
  });

  // Live run, 3 Dec: a summary left pending by a daemon restart started while the memory was opening, before the
  // engine existed ("Cannot read properties of undefined (reading 'compress')"); it only went through on a retry.
  it("a summary pending at a restart runs once the engine is open, not as an error", async () => {
    const root = join(TMP, `r${++k}`);
    const profile = join(root, "p");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "config.json"), JSON.stringify({}));
    const agent = await new FakeAgent().listen();
    cleanup.push(() => agent.close());
    let printed = 0;
    let hung = 0;
    let hang = true;
    const host = new AgyHost(join(root, "agy"));
    const open = () =>
      host.engine("kit", profile, {
        env: { ...process.env, DINOBOT_USER: "Owner" },
        catalogue: () => parseAgyModels(MODELS),
        acp: (o) => acpSession({ ...o, ...agent.sessionOptions(), timeouts: TEST_TIMEOUTS }),
        print: (o) =>
          hang
            ? (hung++, new Promise((_, reject) => o.signal?.addEventListener("abort", () => reject(new Error("aborted")))))
            : (printed++, Promise.resolve({ text: "the summary", result: { status: "SUCCESS", response: "the summary" } })),
      });
    const e = await open();
    e.resume();
    await e.session.send({ id: "m1", parts: [{ type: "text", text: "a long message that needs a summary ".repeat(40) }] });
    await until(() => agent.prompts.length === 1, "the prompt");
    await agent.say(["ok"]);
    await agent.finish();
    await until(() => hung > 0, "the summary under way");
    await host.close();
    hang = false;
    const again = await open();
    cleanup.push(() => host.close());
    again.resume();
    await until(() => printed > 0 || /compress/.test((() => { try { return readFileSync(join(profile, "compactor-errors.jsonl"), "utf8"); } catch { return ""; } })()), "the pending summary");
    let errors = "";
    try {
      errors = readFileSync(join(profile, "compactor-errors.jsonl"), "utf8");
    } catch {}
    assert.doesNotMatch(errors, /reading 'compress'/);
  });

  it("the session's capabilities and methods agree", async () => {
    const { e } = await engine();
    assert.deepEqual(capsMismatch(e.session), []);
    assert.ok(e instanceof AgyEngine);
  });
  // Live run, 4 Dec: agy takes a second session/prompt mid-turn (it steers), but a message sent while a turn ran
  // waited in the inbox and ran as the next turn: the app showed it delivered at once, the model saw it only later,
  // and the chat looked idle while the next turn's session opened.
  it("a message sent while a turn runs goes into that turn: one session, logged in order, receipted once", async () => {
    const { agent, e, profile } = await engine();
    const events: EngineEvent[] = [];
    e.session.on((x) => events.push(x));
    const first = await e.session.send({ id: "m1", parts: [{ type: "text", text: "list ten birds" }] });
    await until(() => agent.prompts.length === 1, "the first prompt");
    await agent.say(["1. Robin\n2. Wren"]);
    await until(() => events.some((x) => x.type === "text" && x.text.includes("Wren")), "the reply so far");
    const got = await e.session.send({ id: "m2", parts: [{ type: "text", text: "stop at three, say PELICAN" }] });
    assert.deepEqual(got, { accepted: "into-turn", turn: first.turn });
    await until(() => agent.prompts.length === 2, "the steer");
    assert.equal(agent.prompts[1]!.sessionId, agent.prompts[0]!.sessionId, "into the running turn's session");
    assert.equal(text(agent.prompts[1]!), "stop at three, say PELICAN");
    await agent.say(["3. Gull. PELICAN"]);
    await agent.finish();
    await until(() => e.quiet(), "the turn's end");
    assert.equal(events.filter((x) => x.type === "turn.start").length, 1);
    assert.equal(events.filter((x) => x.type === "turn.end").length, 1);
    assert.equal(agent.newSessions.length, 1);
    const log = e.memory.root.map((x) => `${x.kind}: ${x.text}`);
    const at = (s: string) => log.findIndex((l) => l.includes(s));
    assert.ok(at("list ten birds") < at("Wren") && at("Wren") < at("say PELICAN") && at("say PELICAN") < at("Gull. PELICAN"), log.join("\n"));
    assert.equal(log.filter((l) => l.includes("say PELICAN")).length, 1);
    assert.equal(e.known("m1"), "done");
    assert.equal(e.known("m2"), "done");
    const steps = readFileSync(join(profile, "cc-delivery.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.id === "m2").map((l) => l.ev);
    assert.deepEqual(steps, ["queued", "steered", "logged"]);
  });

  it("a message to an idle bot starts a turn at once (a DM, a worker report)", async () => {
    const { agent, e } = await engine();
    const got = await e.session.send({ id: "d1", parts: [{ type: "text", text: "[from worker:x] tests passed" }] });
    assert.equal(got.accepted, "turn");
    await until(() => agent.prompts.length === 1, "its prompt");
    await agent.finish();
    await until(() => e.quiet(), "its end");
  });

  it("a message waiting behind a turn that cannot take it (held for background tools) runs next, in order", async () => {
    const { agent, e } = await engine();
    const events: EngineEvent[] = [];
    e.session.on((x) => events.push(x));
    await e.session.send({ id: "m1", parts: [{ type: "text", text: "build" }] });
    await until(() => agent.prompts.length === 1, "the first prompt");
    agent.toolStart("call_1", "run_command", { CommandLine: "make" });
    await agent.finish();
    await until(() => events.some((x) => x.type === "usage" && x.usage.input === 100), "agy's end_turn while the command runs");
    const second = e.session.send({ id: "m2", parts: [{ type: "text", text: "then deploy" }] });
    agent.toolEnd("call_1", { output: "ok" });
    await agent.finish();
    assert.equal((await second).accepted, "turn");
    await until(() => agent.prompts.length === 2, "the next turn");
    assert.equal(agent.newSessions.length, 2);
    await agent.finish();
    await until(() => e.quiet(), "its end");
  });
});

describe("agy usage counts as agy counts it", () => {
  // Live run, 4 Dec: the ledger took the cache reads off agy's input, but agy's input has none in it, so emmet showed
  // 5.8K uncached for a real 293K. The figures below are agy's own records (its conversation store, 3 Dec, cross-checked
  // with agy -p's JSON on 9 Dec): in a later step input 2,309 < cache reads 40,139, so input cannot include them.
  it("a summary's tokens: agy -p's input as is, its cache reads apart, thinking not counted twice", async () => {
    // `agy -p --output-format json`, 9 Dec (gemini-4-neon-low): output 15 holds the 13 thinking; total = input + output.
    const probe = { input_tokens: 11252, output_tokens: 15, thinking_tokens: 13, cache_read_tokens: 0, total_tokens: 11267 };
    assert.equal(probe.input_tokens + probe.output_tokens, probe.total_tokens);
    // A 3 Dec summary as agy stored it (19.5K prompt like its uncached neighbours: 10,743 + 8,786), in agy -p's shape.
    const summary = { input_tokens: 10743, output_tokens: 1462, thinking_tokens: 1280, cache_read_tokens: 8786, total_tokens: 12205 };
    const root = join(TMP, "usage-summary");
    const profile = join(root, "p");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "config.json"), JSON.stringify({ compactorRunner: "engine" }));
    const agent = await new FakeAgent().listen();
    cleanup.push(() => agent.close());
    const host = new AgyHost(join(root, "agy"));
    cleanup.push(() => host.close());
    const e = await host.engine("kit", profile, {
      env: { ...process.env, DINOBOT_USER: "Owner", DINOBOT_AGY_ASK_PERMISSIONS: "" },
      catalogue: () => parseAgyModels(MODELS),
      acp: (o) => acpSession({ ...o, ...agent.sessionOptions(), timeouts: TEST_TIMEOUTS }),
      print: async () => ({ text: "the summary", result: { status: "SUCCESS", response: "the summary", usage: summary } }),
    });
    e.setRun({ model: "gemini-4-neon", effort: "medium" });
    await e.compress({ context: "<chat></chat>", source: "a long message that needs a summary ".repeat(20), merge: false }, new AbortController().signal);
    const logged = readFileSync(join(profile, "compactor-usage.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(logged[0].usage, { input_tokens: 10743, output_tokens: 1462, cache_read_input_tokens: 8786, cache_creation_input_tokens: 0 });
    assert.equal(logged[0].model, "gemini-4-neon-low");
  });
});

describe("agy provider: a message while a turn runs", () => {
  // Live run, 4 Dec: Ctrl+Enter in a bot chat and a bot-dm to a busy bot (both steer) showed the row at once, but agy
  // got the message only after the turn, and the chat showed idle while the next turn's session opened.
  it("a steered message joins the running turn: its row, no turn of its own, the reply after it in the same turn", async () => {
    const agent = await new FakeAgent().listen();
    cleanup.push(() => agent.close());
    // Short paths: the profile's lock socket must fit the system's socket path limit in a deep checkout.
    const root = TMP;
    const bots = join(root, "b");
    const oc = join(root, "o");
    mkdirSync(join(bots, "kit"), { recursive: true });
    writeFileSync(join(bots, "kit", ".optchat-profile"), "kit\n");
    const profile = join(oc, "profiles", "kit");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "config.json"), JSON.stringify({}));
    const host = new AgyHost(join(root, "ah"));
    cleanup.push(() => host.close());
    // The engine on the fake agent, opened first: the provider finds it open.
    await host.engine("kit", profile, { env: { ...process.env, DINOBOT_USER: "Owner" }, catalogue: () => parseAgyModels(MODELS), acp: (o) => acpSession({ ...o, ...agent.sessionOptions(), timeouts: TEST_TIMEOUTS }) });
    const provider = createAgyProvider({ host, botsRoot: bots, optchatHome: oc, models: async () => parseAgyModels(MODELS) });
    const conn = await provider.connect({ versions: [1], capabilities: ["prompt.message", "prompt.steer", "session.persistence"] });
    cleanup.push(() => conn.close());
    const events: ProviderEvent[] = [];
    conn.onEvent((x) => events.push(x));
    await conn.send({ type: "session.open", requestId: "r1", sessionId: "s1", history: "skip", config: { cwd: join(bots, "kit"), env: {}, mcpServers: {}, settings: {}, persist: true } } as never);
    await until(() => events.some((x) => x.type === "session.ready"), "the session");
    const from = events.length;
    await conn.send({ type: "session.prompt", sessionId: "s1", prompt: { clientMessageId: "c1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "list birds" }] } } } as never);
    await until(() => agent.prompts.length === 1, "the first prompt");
    await agent.say(["1. Robin\n2. Wren"]);
    await until(() => events.some((x) => x.type === "timeline.item" && (x.item as { text?: string }).text?.includes("Wren")), "the reply so far");
    await conn.send({ type: "session.prompt", sessionId: "s1", prompt: { clientMessageId: "c2", delivery: "steer", input: { type: "message", content: [{ type: "text", text: "now say PELICAN" }] } } } as never);
    await until(() => agent.prompts.length === 2, "the steer, mid-turn");
    assert.equal(agent.prompts[1]!.sessionId, agent.prompts[0]!.sessionId);
    await agent.say(["PELICAN"]);
    await agent.finish();
    await until(() => events.some((x) => x.type === "session.turn" && x.state === "completed"), "the turn's end");
    const shown = events.slice(from).flatMap((x) =>
      x.type === "timeline.item" && x.item.type === "user_message" ? [`user ${(x.item as { text: string }).text}`]
      : x.type === "timeline.item" && x.item.type === "assistant_message" ? [`${x.item.id}`]
      : x.type === "session.turn" ? [`turn ${x.turnId} ${x.state}`]
      : x.type === "session.prompt_result" ? [`result ${(x.result as { type: string }).type}`]
      : [],
    );
    // Partial rows repeat their id: the order of first sight is what the app shows.
    const firsts = shown.filter((l, i) => shown.indexOf(l) === i);
    assert.deepEqual(firsts, ["user list birds", "result turn", "turn c1 started", "a-c1-0", "user now say PELICAN", "result steer", "a-c1-1", "turn c1 completed"]);
  });

  it("a turn's tokens in the chat's usage: agy's input as is (it has no cache reads in it), the cache reads apart", async () => {
    const agent = await new FakeAgent().listen();
    cleanup.push(() => agent.close());
    const root = join(TMP, "u");
    const bots = join(root, "b");
    const oc = join(root, "o");
    mkdirSync(join(bots, "kit"), { recursive: true });
    writeFileSync(join(bots, "kit", ".optchat-profile"), "kit\n");
    const profile = join(oc, "profiles", "kit");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "config.json"), JSON.stringify({}));
    const host = new AgyHost(join(root, "ah"));
    cleanup.push(() => host.close());
    await host.engine("kit", profile, { env: { ...process.env, DINOBOT_USER: "Owner" }, catalogue: () => parseAgyModels(MODELS), acp: (o) => acpSession({ ...o, ...agent.sessionOptions(), timeouts: TEST_TIMEOUTS }) });
    const provider = createAgyProvider({ host, botsRoot: bots, optchatHome: oc, models: async () => parseAgyModels(MODELS) });
    const conn = await provider.connect({ versions: [1], capabilities: ["prompt.message", "prompt.steer", "session.persistence"] });
    cleanup.push(() => conn.close());
    const events: ProviderEvent[] = [];
    conn.onEvent((x) => events.push(x));
    await conn.send({ type: "session.open", requestId: "r1", sessionId: "s1", history: "skip", config: { cwd: join(bots, "kit"), env: {}, mcpServers: {}, settings: {}, persist: true } } as never);
    await until(() => events.some((x) => x.type === "session.ready"), "the session");
    await conn.send({ type: "session.prompt", sessionId: "s1", prompt: { clientMessageId: "c1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "hello" }] } } } as never);
    await until(() => agent.prompts.length === 1, "the prompt");
    await agent.say(["Hello."]);
    // A live yoda turn, 3 Dec, as agy stored its two model calls: 42,196 + 2,309 uncached, 40,139 cached, 148 + 66 out.
    await agent.finish("end_turn", { inputTokens: 44505, cachedReadTokens: 40139, outputTokens: 214, totalTokens: 44719 });
    await until(() => events.some((x) => x.type === "session.turn" && x.state === "completed"), "the turn's end");
    const counted = events.flatMap((x) => (x.type === "session.usage" && (x.usage as { inputTokens?: number }).inputTokens ? [x.usage as { inputTokens: number; cachedInputTokens: number; outputTokens: number }] : []));
    const last = counted.at(-1)!;
    assert.equal(last.inputTokens, 44505, "uncached input as agy counts it (was 4,366: the cache reads taken off)");
    assert.equal(last.cachedInputTokens, 40139);
    assert.equal(last.outputTokens, 214);
  });

  // Bitzer's audit, 18 Dec: ~90% of an agy bot's tokens were summaries, in compactor-usage.jsonl only.
  it("a summary's tokens in the chat's usage and in usage.json, with the engine and model it ran on", async () => {
    const agent = await new FakeAgent().listen();
    cleanup.push(() => agent.close());
    const root = join(TMP, "us");
    const bots = join(root, "b");
    const oc = join(root, "o");
    mkdirSync(join(bots, "kit"), { recursive: true });
    writeFileSync(join(bots, "kit", ".optchat-profile"), "kit\n");
    const profile = join(oc, "profiles", "kit");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "config.json"), JSON.stringify({}));
    const host = new AgyHost(join(root, "ah"));
    cleanup.push(() => host.close());
    const engine = await host.engine("kit", profile, {
      env: { ...process.env, DINOBOT_USER: "Owner" },
      catalogue: () => parseAgyModels(MODELS),
      acp: (o) => acpSession({ ...o, ...agent.sessionOptions(), timeouts: TEST_TIMEOUTS }),
      print: async () => ({ text: "agy summary", result: { status: "SUCCESS", response: "agy summary", usage: { input_tokens: 30000, output_tokens: 700 } } }),
    });
    const provider = createAgyProvider({ host, botsRoot: bots, optchatHome: oc, models: async () => parseAgyModels(MODELS) });
    const conn = await provider.connect({ versions: [1], capabilities: ["prompt.message", "prompt.steer", "session.persistence"] });
    cleanup.push(() => conn.close());
    const events: ProviderEvent[] = [];
    conn.onEvent((x) => events.push(x));
    await conn.send({ type: "session.open", requestId: "r1", sessionId: "s1", history: "skip", config: { cwd: join(bots, "kit"), env: {}, mcpServers: {}, settings: {}, persist: true } } as never);
    await until(() => events.some((x) => x.type === "session.ready"), "the session");
    await conn.send({ type: "session.prompt", sessionId: "s1", prompt: { clientMessageId: "c1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "hello" }] } } } as never);
    await until(() => agent.prompts.length === 1, "the prompt");
    await agent.say(["Hello."]);
    await agent.finish("end_turn", { inputTokens: 2000, cachedReadTokens: 0, outputTokens: 10, totalTokens: 2010 });
    await until(() => events.some((x) => x.type === "session.turn" && x.state === "completed"), "the turn's end");
    engine.setRun({ model: "gemini-4-neon", effort: "medium" });
    assert.equal(await engine.compress({ context: "<chat></chat>", source: "a long message that needs a summary ".repeat(20), merge: false }, new AbortController().signal), "agy summary");
    await until(() => events.some((x) => x.type === "session.usage" && (x.usage as { inputTokens?: number }).inputTokens === 32000), "the summary in the chat's usage");
    const file = JSON.parse(readFileSync(join(root, "ah", "kit", "usage.json"), "utf8"));
    assert.equal(file.sessions.s1.input, 32000);
    assert.deepEqual(file.sessions.s1.summaries, { "Antigravity gemini-4-neon-low": { n: 1, usd: 0, input: 30000, cached: 0, output: 700 } });
  });
});
