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
import { AgyEngine, AgyHost, uploadPaths } from "../server/agy/engine";
import { agyTurnError, pickerModels, splitModel, streamedText, undeliveredText } from "../server/agy/provider";
import { EngineError } from "../server/engine/contract";
import { createAgyUsageSource, usageReport } from "../server/agy/usage-source";
import { acpSession, modelPick } from "../server/engine/acp/session";
import { blockers, capsMismatch } from "../server/engine/contract";
import { AGY_CAPS, AGY_PROVIDER_ID, engineById, engineOfProvider, readChatSetting, writeChatSetting } from "../shared/engines";
import { BotFiles } from "../server/manage";
import { chatPick, chatPickChanged, sheetChat } from "../client/manage-format";
import { FakeAgent, TEST_TIMEOUTS, until } from "./acp-fake-agent";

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
    assert.deepEqual(chatPick({ provider: "optchat-agy/gemini-4-neon", thinkingOptionId: "high" }), { engine: "optchat-agy", model: { modelId: "gemini-4-neon", thinkingId: "high" } });
    assert.equal(chatPick(null), null);
    assert.deepEqual(sheetChat("optchat-agy", { modelId: "gemini-4-neon", thinkingId: "medium" }), { provider: "optchat-agy/gemini-4-neon", thinkingOptionId: "medium" });
    // A bare engine (its own default model) may be picked without a model; pi needs one.
    assert.deepEqual(sheetChat("optchat-agy", null), { provider: "optchat-agy" });
    assert.equal(sheetChat("optchat", null), undefined);
    const saved = { provider: "optchat-cc/opus", thinkingOptionId: "high" };
    assert.equal(chatPickChanged(saved, "optchat-cc", { modelId: "opus", thinkingId: "high" }), false);
    assert.equal(chatPickChanged(saved, "optchat-agy", { modelId: "gemini-4-neon", thinkingId: "medium" }), true);
    assert.equal(chatPickChanged(saved, "optchat", null), false);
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
  async function engine(prints: Array<{ prompt: string; model?: string; cwd: string }> = [], agentOptions: ConstructorParameters<typeof FakeAgent>[0] = {}) {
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
        env: { ...process.env, DINOBOT_USER: "Owner" },
        catalogue: () => parseAgyModels(MODELS),
        acp: (o) => acpSession({ ...o, ...agent.sessionOptions(), timeouts: TEST_TIMEOUTS }),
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

  it("summaries run on the one-shot completion with the chat's model at its level, text only", async () => {
    const prints: Array<{ prompt: string; model?: string; cwd: string }> = [];
    const { e } = await engine(prints);
    e.setRun({ model: "gemini-4-neon", effort: "high" });
    const line = await e.compress({ context: "<chat></chat>", source: "a long message that needs a summary ".repeat(20), merge: false }, new AbortController().signal);
    assert.equal(line, "the summary");
    assert.equal(prints.length, 1);
    assert.equal(prints[0]!.model, "gemini-4-neon-high");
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
});
