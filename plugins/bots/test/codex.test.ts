/**
 * Unit tests for the OpenAI Codex engine (server/codex/): model catalog & persistent reasoning effort,
 * CLI discovery & one-shot `codex exec` parsing, readable chat errors, quota/rate-limit card, engine table &
 * menu wiring, CodexEngine over a fake `codex app-server --stdio` (persistent thread start & resume across
 * restarts/parks, OptChat view/memory/MCP, mid-turn turn/steer, turn/interrupt, summaries, permissions),
 * and the Paseo provider `optchat-codex`.
 */
import { strict as assert } from "node:assert";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import {
  classify,
  codexComplete,
  CodexError,
  codexVersion,
  findCodex,
  parseCodexExecJson,
  versionAtLeast,
} from "../server/codex/cli";
import { parseCodexModels, pickerModels, codexModels } from "../server/codex/models";
import { codexAsksPermissions, CodexHost, type CodexEngineOptions } from "../server/codex/engine";
import { createCodexSession, readPersistedThread } from "../server/codex/session";
import { codexTurnError, createCodexProvider, undeliveredText } from "../server/codex/provider";
import { codexUsageReport, createCodexUsageSource, rateLimitsFromSnapshot } from "../server/codex/usage-source";
import { blockers, capsMismatch, EngineError, type EngineEvent } from "../server/engine/contract";
import { CODEX_CAPS, CODEX_PROVIDER_ID, engineById, engineOfProvider, readChatSetting, writeChatSetting } from "../shared/engines";
import { chatOfPick, pickChanged, pickOfChat } from "../shared/engine-menu";
import { BotFiles } from "../server/manage";
import { FakeCodexServer } from "./codex-fake-server";

const TMP = mkdtempSync(join(tmpdir(), "cx-"));
const cleanup: Array<() => Promise<unknown>> = [];
after(async () => {
  for (const c of cleanup.reverse()) await c().catch(() => {});
  rmSync(TMP, { recursive: true, force: true });
});

async function until(ok: () => boolean, what: string, ms = 8000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("codex models & persistent reasoning", () => {
  it("parses model/list pages, skips hidden models, preserves ultra and persistent efforts", () => {
    const raw = [
      {
        id: "gpt-6.3-astra",
        model: "gpt-6.3-astra",
        displayName: "GPT-6.3-Astra",
        description: "Flagship model",
        hidden: false,
        isDefault: true,
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [
          { reasoningEffort: "persistent", description: "Long autonomous work" },
          { reasoningEffort: "low", description: "Fast" },
          { reasoningEffort: "ultra", description: "Ultra reasoning" },
          { reasoningEffort: "medium", description: "Balanced" },
        ],
      },
      { id: "hidden-one", model: "hidden-one", displayName: "Hidden", hidden: true },
    ];
    const list = parseCodexModels(raw);
    assert.equal(list.length, 1);
    assert.equal(list[0]!.id, "gpt-6.3-astra");
    assert.equal(list[0]!.isDefault, true);
    assert.deepEqual(
      list[0]!.efforts.map((e) => [e.id, e.label]),
      [
        ["low", "Low"],
        ["medium", "Medium"],
        ["ultra", "Ultra"],
        ["persistent", "Persistent"],
      ],
    );
    const picked = pickerModels(list, "old-model");
    assert.equal(picked.length, 2);
    assert.equal(picked[0]!.defaultThinkingOptionId, "medium");
    assert.ok(picked[0]!.thinkingOptions?.some((t) => t.id === "persistent" && t.label === "Persistent"));
    assert.equal(picked[1]!.id, "old-model");
  });

  it("queries model/list over FakeCodexServer", async () => {
    const server = new FakeCodexServer();
    const list = await codexModels({}, { transport: () => server.makeTransport() });
    assert.deepEqual(
      list.map((m) => m.id),
      ["gpt-6.3-astra", "gpt-6-luna"],
    );
    assert.ok(list[0]!.efforts.some((e) => e.id === "persistent"));
  });
});

describe("codex CLI & exec completion", () => {
  it("finds codex by CODEX_BIN, then ~/.local/bin/codex, then PATH; none: null", () => {
    const home = join(TMP, "home-bin");
    const own = join(home, ".local", "bin");
    mkdirSync(own, { recursive: true });
    assert.equal(findCodex({ HOME: home, PATH: "" }), null);
    writeFileSync(join(own, "codex"), "#!/bin/sh\n");
    chmodSync(join(own, "codex"), 0o755);
    assert.equal(findCodex({ HOME: home, PATH: "" }), join(own, "codex"));
    assert.equal(findCodex({ HOME: home, PATH: "", CODEX_BIN: join(TMP, "missing") }), null);
  });

  it("parses version strings and checks minimum version", () => {
    assert.equal(codexVersion("codex-cli 0.177.3\n"), "0.177.3");
    assert.equal(versionAtLeast("0.177.3", "0.175.0"), true);
    assert.equal(versionAtLeast("0.146.1", "0.175.0"), false);
  });

  it("classifies auth, quota, missing, and other errors", () => {
    assert.equal(classify("401 Unauthorized: Could not parse your authentication token"), "auth");
    assert.equal(classify("Your access token could not be refreshed. Please log out and sign in again."), "auth");
    assert.equal(classify("rateLimitExceeded: 429 too many requests"), "quota");
    assert.equal(classify("spawn codex ENOENT"), "missing");
    assert.equal(classify("backend timeout"), "other");
  });

  it("parses codex exec --json JSONL output and subtracts cached tokens from input", () => {
    const out = [
      '{"type":"thread.started","thread_id":"t1"}',
      '{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"Concise summary."}}',
      '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":60,"output_tokens":12}}',
    ].join("\n");
    assert.deepEqual(parseCodexExecJson(out), {
      text: "Concise summary.",
      usage: { input: 40, cacheRead: 60, output: 12 },
    });
  });

  it("codexComplete runs codex exec --ephemeral --json and handles errors", async () => {
    const bin = join(TMP, "fake-codex");
    const argsFile = join(TMP, "fake-codex.args");
    writeFileSync(
      bin,
      `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\ncat >/dev/null\nif [ "$FAKE_FAIL" = 1 ]; then echo '{"type":"turn.failed","error":{"message":"401 Unauthorized"}}'; exit 1; fi\necho '{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"summary line"}}'\necho '{"type":"turn.completed","usage":{"input_tokens":50,"cached_input_tokens":20,"output_tokens":5}}'\n`,
    );
    chmodSync(bin, 0o755);
    const env = { PATH: process.env.PATH, HOME: TMP, CODEX_BIN: bin };
    const r = await codexComplete({ prompt: "hello", model: "gpt-6-luna", effort: "low", cwd: join(TMP, "exec-cwd"), env });
    assert.equal(r.text, "summary line");
    assert.deepEqual(r.usage, { input: 30, cacheRead: 20, output: 5 });
    const args = readFileSync(argsFile, "utf8").split("\n");
    assert.ok(args.includes("--ephemeral") && args.includes("--json") && args.includes("gpt-6-luna"));
    await assert.rejects(
      codexComplete({ prompt: "x", cwd: join(TMP, "exec-cwd"), env: { ...env, FAKE_FAIL: "1" } }),
      (e: unknown) => e instanceof CodexError && e.kind === "auth",
    );
  });
});

describe("readable chat errors", () => {
  const end = (kind: "auth" | "rate-limit" | "unavailable" | "engine", message: string) =>
    codexTurnError({ type: "turn.end", turn: "t", reason: "error", error: { kind, message } });
  it("gives actionable guidance for sign-in, quota, missing binary, and engine errors", () => {
    assert.match(end("auth", "401"), /codex login/);
    assert.match(end("rate-limit", "rateLimitExceeded"), /quota or rate limit/);
    assert.match(end("unavailable", "spawn codex ENOENT"), /not installed.*CODEX_BIN/);
    assert.equal(end("engine", "server overloaded"), "Codex: server overloaded");
    assert.match(undeliveredText(new EngineError("unavailable", "401 Unauthorized")), /codex login/);
  });
});

describe("quota & rate limits", () => {
  it("maps RateLimitSnapshot primary (5h) and secondary (weekly) windows and plan details", () => {
    const now = Date.parse("2026-12-12T06:00:00Z");
    const r = codexUsageReport(
      {
        rateLimits: {
          limitId: "codex",
          limitName: "Codex",
          planType: "pro",
          primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: Math.floor((now + 3600_000) / 1000) },
          secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: Math.floor((now + 86400_000) / 1000) },
        },
      },
      now,
    );
    assert.equal(r.status, "available");
    if (r.status !== "available") return;
    assert.deepEqual(
      r.windows.map((w) => [w.id, w.label, w.usedPct]),
      [
        ["five_hour", "Session", 25],
        ["seven_day", "Weekly", 60],
      ],
    );
    assert.ok(r.details?.some((d) => d.id === "plan" && d.value === "pro"));
    const norm = rateLimitsFromSnapshot({ primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1800000000 } });
    assert.equal(norm[0]!.kind, "five_hour");
    assert.equal(norm[0]!.percentUsed, 10);
  });

  it("discovers session and global Codex bots, falls back to ledger, and reports expired auth", async () => {
    const root = join(TMP, "usage-bots");
    const bot = (name: string, chat: unknown) => {
      mkdirSync(join(root, name), { recursive: true });
      writeFileSync(join(root, name, ".bot.json"), JSON.stringify({ chat }));
    };
    bot("cc", { engine: "claude-code", model: "opus" });
    const src = createCodexUsageSource({
      botsRoot: root,
      readLimits: async () => ({
        rateLimits: { primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 } },
      }),
    });
    assert.equal((await src.discover({ kind: "global" } as never)).length, 0);
    bot("cdx", { engine: "codex", model: "gpt-6.3-astra", thinkingOptionId: "persistent" });
    assert.deepEqual(
      (await src.discover({ kind: "global" } as never)).map((a) => (a as { input: unknown }).input),
      [{ bot: "cdx" }],
    );
    const scope = (provider: string, cwd: string) => ({ kind: "session" as const, provider, env: { PASEO_AGENT_CWD: cwd } });
    assert.equal((await src.discover(scope(CODEX_PROVIDER_ID, join(root, "cdx")) as never)).length, 1);
    assert.equal((await src.discover(scope("optchat-agy", join(root, "cdx")) as never)).length, 0);
    assert.equal((await src.fetch({ bot: "cdx" })).status, "available");

    const authFail = createCodexUsageSource({
      botsRoot: root,
      readLimits: async () => {
        throw new Error("401 Unauthorized");
      },
    });
    await assert.rejects(authFail.fetch({ bot: "cdx" }), /codex login/);
  });
});

describe("engine table & bot settings", () => {
  it("Codex is in the engine table with valid caps and round-trips through .bot.json", async () => {
    const e = engineById("codex")!;
    assert.equal(e.provider, CODEX_PROVIDER_ID);
    assert.equal(engineOfProvider(`${CODEX_PROVIDER_ID}/gpt-6.3-astra`)?.id, "codex");
    assert.deepEqual(blockers(CODEX_CAPS), []);
    assert.equal(CODEX_CAPS.complete, true);
    assert.equal(CODEX_CAPS.steer, "into-turn");
    assert.deepEqual(readChatSetting({ engine: "codex", model: "gpt-6.3-astra", thinkingOptionId: "persistent" }), {
      provider: "optchat-codex/gpt-6.3-astra",
      thinkingOptionId: "persistent",
    });
    assert.deepEqual(writeChatSetting({ provider: "optchat-codex/gpt-6.3-astra", thinkingOptionId: "persistent" }), {
      engine: "codex",
      model: "gpt-6.3-astra",
      thinkingOptionId: "persistent",
      provider: "optchat-codex/gpt-6.3-astra",
    });
    assert.deepEqual(pickOfChat({ provider: "optchat-codex/gpt-6.3-astra", thinkingOptionId: "persistent" }), {
      provider: "optchat-codex",
      model: { modelId: "gpt-6.3-astra", thinkingId: "persistent" },
    });
    assert.deepEqual(chatOfPick({ provider: "optchat-codex", model: null }), { provider: "optchat-codex" });
    assert.equal(pickChanged({ provider: "optchat-cc/opus" }, { provider: "optchat-codex", model: { modelId: "gpt-6.3-astra", thinkingId: "persistent" } }), true);

    const root = join(TMP, "botfiles");
    mkdirSync(join(root, "kit"), { recursive: true });
    writeFileSync(join(root, "kit", ".optchat-profile"), "kit\n");
    writeFileSync(join(root, "kit", ".bot.json"), JSON.stringify({ name: "Kit" }));
    const files = new BotFiles({ root, optchatHome: join(TMP, "optchat-bf") } as never);
    assert.equal(await files.setChat("kit", { provider: "optchat-codex/gpt-6.3-astra", thinkingOptionId: "persistent" }), true);
    const meta = JSON.parse(readFileSync(join(root, "kit", ".bot.json"), "utf8"));
    assert.deepEqual(meta.chat, {
      engine: "codex",
      model: "gpt-6.3-astra",
      thinkingOptionId: "persistent",
      provider: "optchat-codex/gpt-6.3-astra",
    });
  });
});

describe("CodexEngine over FakeCodexServer", () => {
  let seq = 0;

  async function setup(extra: CodexEngineOptions = {}, sharedServer?: FakeCodexServer) {
    const server = sharedServer ?? new FakeCodexServer();
    const root = join(TMP, `eng-${++seq}`);
    const profile = join(root, "profile");
    const stateDir = join(root, "state");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "config.json"), JSON.stringify({}));
    writeFileSync(join(profile, "AGENTS.md"), "# Kit\n\nAlways reply concisely.\n");
    const summaries: Array<{ prompt: string; model?: string; effort?: string }> = [];
    const makeHost = () => {
      const host = new CodexHost(stateDir);
      cleanup.push(() => host.close());
      const open = () =>
        host.engine("kit", profile, {
          env: { ...process.env, DINOBOT_USER: "Owner", DINOBOT_CODEX_ASK_PERMISSIONS: "" },
          botDir: join(root, "bot"),
          catalogue: () => parseCodexModels(server.models),
          codex: (o) => createCodexSession({ ...o, connect: server.connect, interruptTimeoutMs: 500 }),
          complete: async (o) => {
            summaries.push({ prompt: o.prompt, model: o.model, effort: o.effort });
            return { text: "short summary", usage: { input: 20, cacheRead: 10, output: 4 } };
          },
          ...extra,
        });
      return { host, open };
    };
    mkdirSync(join(root, "bot"), { recursive: true });
    const h = makeHost();
    const e = await h.open();
    e.resume();
    assert.deepEqual(capsMismatch(e.session), []);
    return { server, root, profile, stateDir, host: h.host, e, makeHost, summaries };
  }

  it("starts a persistent thread with developerInstructions & optchat MCP, logs turns, and resumes across host restart", async () => {
    const { server, stateDir, host, e, makeHost } = await setup();
    e.setRun({ model: "gpt-6.3-astra", effort: "persistent" });

    await e.session.send({ id: "m1", parts: [{ type: "text", text: "remember heron" }] });
    await until(() => server.turns.length === 1, "turn 1");
    assert.equal(server.startedThreads.length, 1);
    assert.equal(server.startedThreads[0]!.ephemeral, false);
    assert.equal(server.startedThreads[0]!.approvalPolicy, "never");
    assert.equal(server.startedThreads[0]!.sandbox, "danger-full-access");
    assert.match(String(server.startedThreads[0]!.developerInstructions), /Always reply concisely/);
    const mcpCfg = server.startedThreads[0]!.config as { mcp_servers?: { optchat?: { url?: string } } };
    assert.match(String(mcpCfg?.mcp_servers?.optchat?.url), /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.equal(server.turns[0]!.model, "gpt-6.3-astra");
    assert.equal(server.turns[0]!.effort, "persistent");
    assert.ok(server.turns[0]!.text.includes("<chat>"));
    assert.ok(server.turns[0]!.text.includes("remember heron"));

    await server.tool("t1", "Bash", { command: "echo ok", output: "ok" });
    await server.say(["Noted: ", "heron."]);
    server.emitUsage(120, 40, 15, 200_000);
    await server.finish();
    await until(() => e.quiet(), "turn 1 quiet");

    const savedThread = readPersistedThread(join(stateDir, "kit"));
    assert.ok(savedThread && savedThread.threadId === "thr-1");

    // Second turn on the SAME live thread: no redundant thread/start, no redundant <chat> view.
    await e.session.send({ id: "m2", parts: [{ type: "text", text: "second question" }] });
    await until(() => server.turns.length === 2, "turn 2");
    assert.equal(server.startedThreads.length, 1);
    assert.equal(server.turns[1]!.threadId, "thr-1");
    assert.equal(server.turns[1]!.text, "second question");
    await server.say(["Second answer."]);
    await server.finish();
    await until(() => e.quiet(), "turn 2 quiet");

    // Simulate DinoBot daemon restart: close host and open a brand new CodexHost on the same stateDir + profile.
    await host.close();
    const restarted = makeHost();
    const e2 = await restarted.open();
    e2.resume();
    await e2.session.send({ id: "m3", parts: [{ type: "text", text: "after restart" }] });
    await until(() => server.turns.length === 3, "turn 3 after restart");
    assert.equal(server.resumedThreads.length, 1, "resumed the persisted thread");
    assert.equal(server.resumedThreads[0]!.threadId, "thr-1");
    assert.equal(server.turns[2]!.threadId, "thr-1");
    assert.equal(server.turns[2]!.text, "after restart");
    await server.say(["Resumed cleanly!"]);
    await server.finish();
    await until(() => e2.quiet(), "turn 3 quiet");
  });

  it("falls back to thread/start with OptChat context when thread/resume is rejected", async () => {
    const { server, host, e, makeHost } = await setup();
    await e.session.send({ id: "m1", parts: [{ type: "text", text: "turn one" }] });
    await until(() => server.turns.length === 1, "turn 1");
    await server.say(["reply one"]);
    await server.finish();
    await until(() => e.quiet(), "turn 1 quiet");

    await host.close();
    server.failResume = true;
    const restarted = makeHost();
    const e2 = await restarted.open();
    e2.resume();
    await e2.session.send({ id: "m2", parts: [{ type: "text", text: "turn two" }] });
    await until(() => server.turns.length === 2, "turn 2");
    assert.equal(server.resumedThreads.length, 1);
    assert.equal(server.startedThreads.length, 2, "fell back to a fresh persistent thread");
    assert.match(server.turns[1]!.text, /<previous_exchange>[\s\S]*reply one[\s\S]*<\/previous_exchange>/);
    await server.say(["reply two"]);
    await server.finish();
    await until(() => e2.quiet(), "turn 2 quiet");
  });

  it("steers mid-turn via turn/steer and logs the steered input in order", async () => {
    const { server, e } = await setup();
    const events: EngineEvent[] = [];
    e.session.on((ev) => events.push(ev));

    await e.session.send({ id: "m1", parts: [{ type: "text", text: "start long task" }] });
    await until(() => server.turns.length === 1, "turn 1");
    await server.say(["Working on it..."]);

    const steerRes = await e.session.send({ id: "m2", parts: [{ type: "text", text: "[dm 01ABC from bob to kit] check tests too" }] });
    assert.equal(steerRes.accepted, "into-turn");
    assert.equal(server.steers.length, 1);
    assert.equal(server.steers[0]!.expectedTurnId, server.turns[0]!.turnId);
    assert.match(server.steers[0]!.text, /check tests too/);

    await server.say(["Done, tests checked."]);
    await server.finish();
    await until(() => e.quiet(), "turn done");
    assert.ok(events.some((ev) => ev.type === "turn.input" && ev.message === "m2"));
    assert.ok(e.memory.root.some((r) => r.kind === "user" && r.text.includes("check tests too")));
  });

  it("interrupts mid-turn with turn/interrupt and ends with reason stopped", async () => {
    const { server, e } = await setup();
    const events: EngineEvent[] = [];
    e.session.on((ev) => events.push(ev));

    await e.session.send({ id: "m1", parts: [{ type: "text", text: "run forever" }] });
    await until(() => server.turns.length === 1, "turn started");
    await e.session.interrupt();
    await until(() => e.quiet(), "interrupted");
    assert.equal(server.interrupts.length, 1);
    const end = events.find((ev) => ev.type === "turn.end");
    assert.ok(end && end.type === "turn.end" && end.reason === "stopped");
  });

  it("parks when idle and resumes the persistent thread on the next turn", async () => {
    const { server, e } = await setup();
    await e.session.send({ id: "m1", parts: [{ type: "text", text: "hi" }] });
    await until(() => server.turns.length === 1, "turn 1");
    await server.say(["hello"]);
    await server.finish();
    await until(() => e.quiet(), "quiet before park");

    assert.equal(await e.session.park!(), true);
    await e.session.send({ id: "m2", parts: [{ type: "text", text: "back again" }] });
    await until(() => server.turns.length === 2, "turn 2 after park");
    assert.equal(server.resumedThreads.length, 1);
    assert.equal(server.turns[1]!.threadId, "thr-1");
    await server.say(["welcome back"]);
    await server.finish();
    await until(() => e.quiet(), "quiet after unpark");
  });

  it("summarises through codexComplete on CODEX_SUMMARY_MODEL (gpt-6-luna · low)", async () => {
    const { e, summaries } = await setup();
    const res = await e.compress({ context: "<chat></chat>", source: "long conversation ".repeat(30), merge: false }, new AbortController().signal);
    assert.equal(res, "short summary");
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0]!.model, "gpt-6-luna");
    assert.equal(summaries[0]!.effort, "low");
  });

  it("DINOBOT_CODEX_ASK_PERMISSIONS=1 enables on-request approval cards", async () => {
    assert.equal(codexAsksPermissions({ env: {} }), false);
    assert.equal(codexAsksPermissions({ env: { DINOBOT_CODEX_ASK_PERMISSIONS: "1" } }), true);
    const { server, e } = await setup({ askPermissions: true });
    const perms: Array<{ id: string; tool: string }> = [];
    e.session.on((ev) => {
      if (ev.type === "permission") perms.push({ id: ev.id, tool: ev.tool });
    });
    await e.session.send({ id: "m1", parts: [{ type: "text", text: "run ls" }] });
    await until(() => server.turns.length === 1, "turn started");
    assert.equal(server.startedThreads[0]!.approvalPolicy, "on-request");
    const asked = server.askCommand("ls -la", "/tmp");
    await until(() => perms.length === 1, "permission event emitted");
    assert.equal(perms[0]!.tool, "Bash");
    await e.session.permission!(perms[0]!.id, { allow: true });
    assert.deepEqual(await asked, { allow: true });
    await server.finish();
    await until(() => e.quiet(), "done");
  });
});

describe("createCodexProvider (optchat-codex)", () => {
  it("lists catalog, opens with history replay, configures persistent effort, steers, compacts, and tracks usage", async () => {
    const root = join(TMP, "prov-bots");
    const optchatHome = join(TMP, "prov-optchat");
    const botDir = join(root, "kit");
    const profileDir = join(optchatHome, "profiles", "kit");
    mkdirSync(botDir, { recursive: true });
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(botDir, ".optchat-profile"), "kit\n");
    writeFileSync(join(botDir, ".bot.json"), JSON.stringify({ name: "Kit", chat: { engine: "codex", model: "gpt-6.3-astra", thinkingOptionId: "persistent", provider: "optchat-codex/gpt-6.3-astra" } }));
    writeFileSync(join(profileDir, "config.json"), JSON.stringify({}));

    const server = new FakeCodexServer();
    const host = new CodexHost(join(root, ".codex"));
    cleanup.push(() => host.close());

    // Pre-open the engine with FakeCodexServer so provider uses it.
    await host.engine("kit", profileDir, {
      env: { ...process.env, DINOBOT_USER: "Owner" },
      botDir,
      catalogue: () => parseCodexModels(server.models),
      codex: (o) => createCodexSession({ ...o, connect: server.connect, interruptTimeoutMs: 500 }),
      complete: async () => ({ text: "sum" }),
    });

    const provider = createCodexProvider({
      host,
      botsRoot: root,
      optchatHome,
      models: async () => parseCodexModels(server.models),
      status: async () => ({ bin: "/bin/codex", version: "0.177.3", problem: null, warning: null }),
    });

    assert.equal((await provider.status!({ env: process.env, config: {} } as never)).available, true);
    const conn = await provider.connect({ versions: [1], capabilities: ["prompt.message", "prompt.steer", "prompt.command", "session.configure", "session.list", "session.persistence"] });
    cleanup.push(() => conn.close());

    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));

    await conn.send({ type: "catalog", requestId: "r-cat" });
    await until(() => events.some((e) => e.type === "catalog" && e.requestId === "r-cat"), "catalog");
    const cat = events.find((e) => e.type === "catalog") as Extract<ProviderEvent, { type: "catalog" }>;
    assert.ok(cat.catalog.models.some((m) => m.id === "gpt-6.3-astra" && m.thinkingOptions?.some((t) => t.id === "persistent")));

    await conn.send({
      type: "session.open",
      requestId: "r-open",
      sessionId: "s1",
      history: "replay",
      config: { cwd: botDir, title: "Kit", model: "gpt-6.3-astra", thinkingOption: "persistent" },
    } as never);
    await until(() => events.some((e) => e.type === "session.ready" && e.sessionId === "s1"), "session ready");

    await conn.send({
      type: "session.prompt",
      sessionId: "s1",
      prompt: { clientMessageId: "p1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "hello codex" }] } },
    } as never);
    await until(() => server.turns.length === 1, "provider turn 1");
    assert.equal(server.turns[0]!.effort, "persistent");

    // Steer while running.
    await conn.send({
      type: "session.prompt",
      sessionId: "s1",
      prompt: { clientMessageId: "p2", delivery: "steer", input: { type: "message", content: [{ type: "text", text: "steer note" }] } },
    } as never);
    await until(() => server.steers.length === 1, "provider steer");

    await server.say(["Hello back!"]);
    server.emitUsage(200, 50, 25, 200_000);
    server.emitRateLimits(30, 55);
    await server.finish();
    await until(() => events.some((e) => e.type === "session.turn" && e.turnId === "p1" && e.state === "completed"), "turn 1 completed");

    // /compact invokes thread/compact/start.
    await conn.send({
      type: "session.prompt",
      sessionId: "s1",
      prompt: { clientMessageId: "p3", delivery: "auto", input: { type: "command", name: "compact", arguments: "" } },
    } as never);
    await until(() => server.compacts.length === 1, "compact called");

    // Check sessions listing & usage.json rate limits.
    await conn.send({ type: "sessions", requestId: "r-list" } as never);
    await until(() => events.some((e) => e.type === "sessions" && e.requestId === "r-list"), "sessions list");
    const listEv = events.find((e) => e.type === "sessions") as Extract<ProviderEvent, { type: "sessions" }>;
    assert.equal(listEv.sessions.length, 1);
    assert.equal(listEv.sessions[0]!.title, "kit");

    const usageFile = JSON.parse(readFileSync(join(host.botDir("kit"), "usage.json"), "utf8"));
    assert.ok(Array.isArray(usageFile.rateLimits) && usageFile.rateLimits.length === 2);
  });
});
