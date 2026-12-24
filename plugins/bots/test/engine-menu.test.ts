/**
 * The one engine / model / thinking menu (MU1): the descriptor built from the engine table (shared/engine-menu.ts), the
 * picks it saves (.bot.json `chat`, `chatBefore` for rollback), its notes, the summaries section's facts per engine
 * (Antigravity included), and the save path: the same engine switches the open chat in place, another engine does not.
 */
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ENGINES } from "../shared/engines";
import {
  ENGINE_MENU,
  MENU_PROVIDERS,
  NEW_CHAT_NOTE,
  chatOfPick,
  engineChanges,
  isBotChat,
  liveChat,
  menuEngine,
  menuNote,
  pickChanged,
  chipLabel,
  shortModelName,
  pickOfChat,
  summariesInfo,
  summariesLine,
} from "../shared/engine-menu";
import { runnerNote } from "../shared/compactor";
import { BotFiles } from "../server/manage";
import { BotsService, concreteChat, type AgentLike, type BotsPaseo } from "../server/bots";

const TMP = join(import.meta.dirname, "..", ".test-tmp-engine-menu");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
after(() => rmSync(TMP, { recursive: true, force: true }));

describe("the descriptor", () => {
  it("lists every engine in the table, in its order, with its provider", () => {
    assert.deepEqual(
      ENGINE_MENU.map((e) => [e.id, e.label, e.provider]),
      ENGINES.map((e) => [e.id, e.label, e.provider]),
    );
    assert.deepEqual(MENU_PROVIDERS, ["optchat", "optchat-cc", "optchat-agy", "optchat-codex"]);
    assert.deepEqual(
      ENGINE_MENU.map((e) => e.needsModel),
      [true, false, false, false],
    );
  });

  it("names who writes each engine's summaries: pi itself, Claude Code in session, Antigravity on agy -p", () => {
    const by = Object.fromEntries(ENGINE_MENU.map((e) => [e.id, e]));
    assert.equal(by.pi!.summaries.runner, "self");
    assert.equal(by.pi!.runners, null);
    assert.equal(by["claude-code"]!.summaries.runner, "in-session");
    assert.deepEqual(by["claude-code"]!.runners, ["auto", "in-session", "pi"]);
    assert.equal(by.antigravity!.summaries.runner, "engine");
    assert.match(by.antigravity!.summaries.how, /agy -p/);
    assert.deepEqual(by.antigravity!.runners, ["auto", "engine", "pi"]);
    assert.equal(by.codex!.summaries.runner, "engine");
    assert.match(by.codex!.summaries.how, /codex exec/);
    assert.deepEqual(by.codex!.runners, ["auto", "engine", "pi"]);
  });

  it("an engine summarises on its own completion exactly when it has one (caps.complete)", () => {
    for (const engine of ENGINES) {
      if (engine.summaries.runner === "self") continue;
      assert.equal(engine.summaries.runner === "engine", engine.caps.complete, engine.id);
    }
  });

  it("finds an entry by engine id or by any provider it runs", () => {
    assert.equal(menuEngine("antigravity")?.provider, "optchat-agy");
    assert.equal(menuEngine("optchat-agy/gemini-4-neon")?.id, "antigravity");
    assert.equal(menuEngine("optchat-cc")?.id, "claude-code");
    assert.equal(menuEngine("optchat/openai-codex/gpt-6.1-luna")?.id, "pi");
    assert.equal(menuEngine("codex")?.provider, "optchat-codex");
    assert.equal(menuEngine("optchat-codex/gpt-6.3-astra")?.id, "codex");
    assert.equal(menuEngine("nonesuch"), null);
    assert.equal(menuEngine(null), null);
  });
});

describe("picks and saved chats", () => {
  it("a saved chat round-trips through the menu's pick", () => {
    for (const chat of [
      { provider: "optchat/openai-codex/gpt-6.1-luna", thinkingOptionId: "low" },
      { provider: "optchat-cc/sonnet", thinkingOptionId: "medium" },
      { provider: "optchat-agy/gemini-4-neon", thinkingOptionId: "medium" },
      { provider: "optchat-cc/opus" },
    ]) {
      assert.deepEqual(chatOfPick(pickOfChat(chat)!), chat);
    }
    assert.equal(pickOfChat(null), null);
    assert.equal(pickOfChat({ provider: "nobody/x" }), null);
  });

  it("an engine with its own default runs with no model; pi needs one; thinking only with a model", () => {
    assert.deepEqual(chatOfPick({ provider: "optchat-cc", model: null }), { provider: "optchat-cc" });
    assert.deepEqual(chatOfPick({ provider: "optchat-agy", model: { modelId: "", thinkingId: "high" } }), { provider: "optchat-agy" });
    assert.equal(chatOfPick({ provider: "optchat", model: null }), undefined);
    assert.equal(chatOfPick({ provider: "nobody", model: { modelId: "x", thinkingId: null } }), undefined);
  });

  it("changed: model or thinking differ; a pick that cannot run is no change", () => {
    const saved = { provider: "optchat-cc/sonnet", thinkingOptionId: "medium" };
    assert.equal(pickChanged(saved, { provider: "optchat-cc", model: { modelId: "sonnet", thinkingId: "medium" } }), false);
    assert.equal(pickChanged(saved, { provider: "optchat-cc", model: { modelId: "sonnet", thinkingId: "high" } }), true);
    assert.equal(pickChanged(saved, { provider: "optchat-cc", model: { modelId: "opus", thinkingId: "medium" } }), true);
    assert.equal(pickChanged(saved, { provider: "optchat", model: null }), false);
    assert.equal(pickChanged(null, { provider: "optchat-agy", model: null }), true);
  });

  it("only another engine starts a new chat", () => {
    const cc = { provider: "optchat-cc/sonnet" };
    assert.equal(engineChanges(cc, { provider: "optchat-cc/opus", thinkingOptionId: "high" }), false);
    assert.equal(engineChanges(cc, { provider: "optchat-cc" }), false);
    assert.equal(engineChanges(cc, { provider: "optchat-agy/gemini-4-neon" }), true);
    assert.equal(engineChanges(null, { provider: "optchat-cc" }), true);
  });

  it("the note under the menu says what saving does", () => {
    const saved = { provider: "optchat-cc/sonnet", thinkingOptionId: "medium" };
    const same = { provider: "optchat-cc", model: { modelId: "sonnet", thinkingId: "medium" } };
    const model = { provider: "optchat-cc", model: { modelId: "opus", thinkingId: "medium" } };
    const engine = { provider: "optchat-agy", model: null };
    assert.equal(menuNote("edit", saved, same), "What this bot's chats run on.");
    assert.equal(menuNote("chat", saved, same), null);
    assert.equal(menuNote("edit", saved, model), "Saving switches the open chat to this model.");
    assert.equal(menuNote("chat", saved, model), "Applies to this chat now.");
    assert.equal(menuNote("edit", saved, engine), NEW_CHAT_NOTE);
    assert.equal(menuNote("chat", saved, engine), NEW_CHAT_NOTE);
    assert.equal(menuNote("edit", null, { provider: "optchat", model: null }), "Not chosen: your default bot model.");
    assert.equal(menuNote("new", null, { provider: "optchat", model: null }), "Not chosen: your default bot model.");
    assert.equal(menuNote("new", null, model), "Change it later from the chat's model menu.");
  });

  it("the composer chip's fallback words (apps without ComposerModelChip): short model, thinking, no engine", () => {
    assert.equal(chipLabel({ provider: "optchat-agy", model: { modelId: "gemini-4-neon", thinkingId: "medium" } }), "Gemini 4 Neon · medium");
    assert.equal(chipLabel({ provider: "optchat-cc", model: { modelId: "claude-opus-5-5", thinkingId: "medium" } }), "Opus 5.5 · medium");
    assert.equal(chipLabel({ provider: "optchat-cc", model: null }), "Default");
    assert.equal(chipLabel({ provider: "optchat", model: { modelId: "openai-codex/gpt-6.1-luna", thinkingId: null } }, "GPT-6.1 Luna"), "GPT-6.1 Luna");
    assert.equal(shortModelName("openai-codex/gpt-6.1-luna"), "GPT 6.1 Luna");
    assert.equal(shortModelName("claude"), "Claude");
  });
});

describe("the composer's menu", () => {
  it("takes over a bot's chat only (labelled, on a bot engine)", () => {
    assert.equal(isBotChat({ provider: "optchat-agy", labels: { bot: "kit" } }), true);
    assert.equal(isBotChat({ provider: "optchat/openai-codex/gpt-6.1-luna", labels: { bot: "kit" } }), true);
    assert.equal(isBotChat({ provider: "optchat-cc", labels: {} }), false);
    assert.equal(isBotChat({ provider: "claude", labels: { bot: "kit" } }), false);
  });

  it("reads the running chat as the saved run and the pick", () => {
    assert.deepEqual(liveChat({ provider: "optchat-cc", model: "sonnet", thinkingOptionId: "medium" }), {
      run: { provider: "optchat-cc/sonnet", thinkingOptionId: "medium" },
      pick: { provider: "optchat-cc", model: { modelId: "sonnet", thinkingId: "medium" } },
    });
    assert.deepEqual(liveChat({ provider: "optchat-agy", model: null, thinkingOptionId: null }), {
      run: { provider: "optchat-agy" },
      pick: { provider: "optchat-agy", model: null },
    });
    assert.equal(liveChat({ provider: "claude", model: "opus", thinkingOptionId: null }), null);
  });
});

describe("the summaries section, from the descriptor", () => {
  it("states each engine's real runner, Antigravity included", () => {
    assert.equal(summariesLine(menuEngine("pi")!), "Summaries run in pi-optchat's own compactor, inside the chat, on the compaction model below.");
    assert.equal(summariesLine(menuEngine("claude-code")!), "Summaries run in the bot's Claude Code session.");
    assert.equal(summariesLine(menuEngine("antigravity")!), "Summaries run on Antigravity (agy -p, your Google plan) on gemini-4-hydrogen · low.");
  });

  it("gives the choices and the summary model for an engine that summarises itself; none for pi", () => {
    assert.deepEqual(summariesInfo(menuEngine("antigravity")!, { provider: "optchat-agy/gemini-4-neon", thinkingOptionId: "medium" }), {
      engine: "antigravity",
      label: "Antigravity",
      how: "agy -p, your Google plan",
      choices: ["auto", "engine", "pi"],
      model: "gemini-4-hydrogen · low",
      claude: "Claude Code, your Claude sign-in",
      claudeThen: "agy -p, your Google plan",
    });
    assert.deepEqual(summariesInfo(menuEngine("claude-code")!, { provider: "optchat-cc/opus" }), {
      engine: "claude-code",
      label: "Claude Code",
      how: "the bot's Claude Code session",
      choices: ["auto", "in-session", "pi"],
      model: null,
    });
    assert.equal(summariesInfo(menuEngine("pi")!, null), null);
  });

  it("the runner note takes its words from the engine, not a fixed name", () => {
    const sonnet = { provider: "anthropic", model: "claude-sonnet-5-5", thinking: "medium" as const };
    const cc = summariesInfo(menuEngine("claude-code")!, null)!;
    const agy = summariesInfo(menuEngine("antigravity")!, { provider: "optchat-agy/gemini-4-neon" })!;
    assert.match(runnerNote("auto", sonnet, "in-session", cc), /the bot's Claude Code session/);
    assert.match(runnerNote("auto", sonnet, "engine", agy), /Antigravity|agy -p/);
    assert.doesNotMatch(runnerNote("auto", sonnet, "engine", agy), /Claude Code/);
  });
});

describe("saving a pick", () => {
  function bot(id: string, chat?: object) {
    const root = join(TMP, `root-${id}`);
    mkdirSync(join(root, id), { recursive: true });
    writeFileSync(join(root, id, ".optchat-profile"), `${id}\n`);
    writeFileSync(join(root, id, ".bot.json"), JSON.stringify({ name: id, ...(chat ? { chat } : {}) }));
    return root;
  }

  it(".bot.json `chat` takes the pick and keeps the one it replaced as `chatBefore`", async () => {
    const root = bot("kit", { engine: "claude-code", model: "sonnet", thinkingOptionId: "medium", provider: "optchat-cc/sonnet" });
    const files = new BotFiles({ root, optchatHome: join(TMP, "optchat") } as never);
    const pick = { provider: "optchat-cc", model: { modelId: "opus", thinkingId: "high" } };
    assert.equal(await files.setChat("kit", chatOfPick(pick)!), true);
    const meta = JSON.parse(readFileSync(join(root, "kit", ".bot.json"), "utf8"));
    assert.deepEqual(meta.chat, { engine: "claude-code", model: "opus", thinkingOptionId: "high", provider: "optchat-cc/opus" });
    assert.deepEqual(meta.chatBefore, { engine: "claude-code", model: "sonnet", thinkingOptionId: "medium", provider: "optchat-cc/sonnet" });
    assert.deepEqual(pickOfChat(await files.chat("kit")), pick);
  });

  function paseoWith(agents: AgentLike[]) {
    const calls: string[] = [];
    const paseo: BotsPaseo = {
      projects: { list: async () => ({ projects: [] }) },
      agents: {
        list: async () => ({ entries: agents.map((agent) => ({ agent })) }),
        ref: (id) => ({
          archive: async () => ({}),
          setModel: async (model: string | null) => void calls.push(`${id} model ${model}`),
          setThinkingOption: async (thinking: string | null) => void calls.push(`${id} thinking ${thinking}`),
        }),
      },
      workspaces: { open: async () => ({ agents: { create: async () => ({ id: "new" }) } }) },
      config: { get: async () => ({}) },
    };
    return { paseo, calls };
  }

  it("the same engine switches the open chat in place (same agent)", async () => {
    const root = bot("kit");
    const { paseo, calls } = paseoWith([{ id: "a1", cwd: join(root, "kit"), provider: "optchat-cc", model: "sonnet", labels: { bot: "kit" } }]);
    const got = await new BotsService(root).applyInPlace("kit", paseo, { provider: "optchat-cc/opus", thinkingOptionId: "high" });
    assert.deepEqual(got, { agentId: "a1" });
    assert.deepEqual(calls, ["a1 model opus", "a1 thinking high"]);
  });

  it("only thinking changed: the model is left alone", async () => {
    const root = bot("kit");
    const { paseo, calls } = paseoWith([{ id: "a1", cwd: join(root, "kit"), provider: "optchat-cc", model: "sonnet", labels: { bot: "kit" } }]);
    await new BotsService(root).applyInPlace("kit", paseo, { provider: "optchat-cc/sonnet" });
    assert.deepEqual(calls, ["a1 thinking null"]);
  });

  it("another engine, no open chat, or an app without the setters: not in place (the caller starts a new chat)", async () => {
    const root = bot("kit");
    const cc: AgentLike = { id: "a1", cwd: join(root, "kit"), provider: "optchat-cc", model: "sonnet", labels: { bot: "kit" } };
    const other = paseoWith([cc]);
    assert.equal(await new BotsService(root).applyInPlace("kit", other.paseo, { provider: "optchat-agy/gemini-4-neon" }), null);
    assert.deepEqual(other.calls, []);
    assert.equal(await new BotsService(root).applyInPlace("kit", paseoWith([]).paseo, { provider: "optchat-cc/opus" }), null);
    const old = paseoWith([cc]);
    old.paseo.agents.ref = () => ({ archive: async () => ({}) });
    assert.equal(await new BotsService(root).applyInPlace("kit", old.paseo, { provider: "optchat-cc/opus" }), null);
  });
});

describe("a chat on an engine saved without a model", () => {
  const listing = (models: Array<{ id: string; isDefault?: boolean; isSelectable?: boolean }>, error: string | null = null) => {
    const asked: string[] = [];
    return {
      asked,
      paseo: {
        providers: {
          listModels: async (provider: string) => {
            asked.push(provider);
            return { models, error };
          },
        },
      },
    };
  };

  it("starts on the provider's default model, as Paseo needs provider/model", async () => {
    const l = listing([{ id: "gemini-flash" }, { id: "gemini-pro", isDefault: true }]);
    assert.deepEqual(await concreteChat({ provider: "optchat-agy" }, l.paseo), { provider: "optchat-agy/gemini-pro" });
    assert.deepEqual(l.asked, ["optchat-agy"]);
  });

  it("takes the first selectable model when none is the default, and keeps the thinking", async () => {
    const l = listing([{ id: "hidden", isSelectable: false }, { id: "sonnet" }]);
    assert.deepEqual(await concreteChat({ provider: "optchat-cc", thinkingOptionId: "high" }, l.paseo), {
      provider: "optchat-cc/sonnet",
      thinkingOptionId: "high",
    });
  });

  it("leaves a config with a model alone", async () => {
    const l = listing([{ id: "other", isDefault: true }]);
    assert.deepEqual(await concreteChat({ provider: "optchat-cc/opus" }, l.paseo), { provider: "optchat-cc/opus" });
    assert.deepEqual(l.asked, []);
  });

  it("fails clearly when the provider has no model to offer", async () => {
    await assert.rejects(concreteChat({ provider: "optchat-agy" }, listing([], "not signed in").paseo), /No model to start a chat on optchat-agy: not signed in/);
    await assert.rejects(concreteChat({ provider: "optchat-agy" }, listing([{ id: "x", isSelectable: false }]).paseo), /No model to start a chat on optchat-agy\./);
    assert.deepEqual(await concreteChat({ provider: "optchat-agy" }, {}), { provider: "optchat-agy" });
  });
});
