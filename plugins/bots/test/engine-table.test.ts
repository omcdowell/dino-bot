// The engine table (shared/engines.ts, unit U6): one `chat.engine` setting, the older `chat.provider` still read, and
// every place that named an engine by its provider id asking the table instead.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { blockers } from "../server/engine/contract";
import { CC_SDK_CAPS as CC_SDK_FROM_ENGINE } from "../server/engine/cc";
import { botChatConfig, carriedChatConfig, chatEngine, chatFor, botOfAgent } from "../server/bots";
import {
  CC_SDK_CAPS,
  ENGINES,
  chatProvider,
  engineById,
  engineOfProvider,
  isOptChatProvider,
  providerModel,
  readChatSetting,
  runnableProvider,
  writeChatSetting,
} from "../shared/engines";
import { OPTCHAT_PROVIDER } from "../shared/rpc";

const TMP = join(import.meta.dirname, "..", ".test-tmp-engine-table");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
after(() => rmSync(TMP, { recursive: true, force: true }));

test("the table: unique ids and providers, every engine can run OptChat, every login says where it is allowed", () => {
  assert.deepEqual(ENGINES.map((e) => e.id), ["pi", "claude-code", "antigravity", "codex"]);
  assert.equal(new Set(ENGINES.map((e) => e.provider)).size, ENGINES.length);
  for (const e of ENGINES) {
    assert.deepEqual(blockers(e.caps), [], e.id);
    assert.ok(e.logins.length > 0, e.id);
    for (const l of e.logins) assert.match(l.inPublicProduct, /^(allowed|needs-approval|forbidden)$/);
  }
  assert.equal(engineById("pi")!.provider, OPTCHAT_PROVIDER);
  // One home for Claude Code's capabilities: the contract suite's import is the table's.
  assert.equal(CC_SDK_FROM_ENGINE, CC_SDK_CAPS);
  assert.equal(engineById("claude-code")!.runtimes?.sdk, CC_SDK_CAPS);
});

test("provider strings: engine, model, OptChat agents", () => {
  assert.equal(engineOfProvider("optchat-cc")?.id, "claude-code");
  assert.equal(engineOfProvider("optchat-cc/opus")?.id, "claude-code");
  assert.equal(engineOfProvider("optchat/openai-codex/gpt-6-sol")?.id, "pi");
  assert.equal(engineOfProvider("optchat-ccx"), null);
  assert.equal(engineOfProvider("claude/opus"), null);
  assert.equal(engineOfProvider(undefined), null);
  assert.equal(providerModel("optchat/openrouter/z-ai/glm-5.3"), "openrouter/z-ai/glm-5.3");
  assert.equal(providerModel("optchat-cc"), "");
  assert.equal(chatProvider(engineById("claude-code")!, null), "optchat-cc");
  assert.equal(isOptChatProvider("optchat"), true);
  assert.equal(isOptChatProvider("optchat-cc"), true);
  assert.equal(isOptChatProvider("claude"), false);
  // pi needs a model (none: the host's pick, so the bot has no chat setting of its own); Claude Code may use its own.
  assert.equal(runnableProvider("optchat"), false);
  assert.equal(runnableProvider("optchat-cc"), true);
});

test("chat.engine is read; the older chat.provider still is; engine wins when both are there", () => {
  assert.deepEqual(readChatSetting({ engine: "claude-code", model: "opus", thinkingOptionId: "high" }), { provider: "optchat-cc/opus", thinkingOptionId: "high" });
  assert.deepEqual(readChatSetting({ engine: "claude-code" }), { provider: "optchat-cc" });
  assert.deepEqual(readChatSetting({ engine: "pi", model: "openai-codex/gpt-6-sol" }), { provider: "optchat/openai-codex/gpt-6-sol" });
  assert.equal(readChatSetting({ engine: "pi" }), null);
  assert.equal(readChatSetting({ engine: "nonesuch", provider: "optchat-cc" }), null);
  assert.deepEqual(readChatSetting({ provider: "optchat-cc/claude-opus-5-5", thinkingOptionId: "medium" }), { provider: "optchat-cc/claude-opus-5-5", thinkingOptionId: "medium" });
  assert.deepEqual(readChatSetting({ provider: "optchat/anthropic/claude-opus-5-5" }), { provider: "optchat/anthropic/claude-opus-5-5" });
  assert.equal(readChatSetting({ provider: "pi/x" }), null);
  assert.equal(readChatSetting({ provider: "optchat" }), null);
  assert.equal(readChatSetting(undefined), null);
  assert.equal(readChatSetting("optchat-cc"), null);
  assert.deepEqual(readChatSetting({ engine: "claude-code", model: "sonnet", provider: "optchat/anthropic/x" }), { provider: "optchat-cc/sonnet" });
});

test("a write keeps the setting and the older provider beside it, and reads back as it was", () => {
  for (const run of [{ provider: "optchat-cc/opus", thinkingOptionId: "high" }, { provider: "optchat-cc" }, { provider: "optchat/openrouter/z-ai/glm-5.3", thinkingOptionId: "low" }]) {
    const chat = writeChatSetting(run);
    assert.equal(chat.provider, run.provider);
    assert.deepEqual(readChatSetting(chat), run);
    // A rollback reads only `provider` (and the effort): the same run.
    assert.deepEqual(readChatSetting({ provider: chat.provider, thinkingOptionId: chat.thinkingOptionId }), run);
  }
  assert.deepEqual(writeChatSetting({ provider: "optchat-cc/opus" }), { engine: "claude-code", model: "opus", provider: "optchat-cc/opus" });
  assert.throws(() => writeChatSetting({ provider: "claude/opus" }));
});

test("bots.ts reads chat.engine from .bot.json and names engines by the table's ids", async () => {
  const dir = join(TMP, "ada");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".bot.json"), JSON.stringify({ chat: { engine: "claude-code", model: "sonnet", thinkingOptionId: "low" } }));
  assert.deepEqual(await botChatConfig(dir), { provider: "optchat-cc/sonnet", thinkingOptionId: "low" });
  assert.equal(chatEngine({ provider: "optchat-cc/sonnet" }), "claude-code");
  assert.equal(chatEngine({ provider: "optchat/openai-codex/gpt-6-sol" }), "pi");
  assert.equal(chatEngine({ provider: "nonesuch" }), "");
  // A chat's own model carries over on either engine; pi with no model reported carries nothing.
  assert.deepEqual(carriedChatConfig({ id: "a", provider: "optchat-cc", model: "opus" } as never), { provider: "optchat-cc/opus" });
  assert.deepEqual(carriedChatConfig({ id: "a", provider: "optchat-cc" } as never), { provider: "optchat-cc" });
  assert.equal(carriedChatConfig({ id: "a", provider: "optchat" } as never), null);
  assert.equal(carriedChatConfig({ id: "a", provider: "claude", model: "x" } as never), null);
  const bot = { id: "ada", cwd: dir };
  assert.equal(chatFor(bot, [{ id: "x", provider: "optchat-cc", cwd: dir } as never])?.id, "x");
  assert.equal(botOfAgent({ id: "x", provider: "optchat-cc", cwd: dir } as never, [bot]), "ada");
  assert.equal(botOfAgent({ id: "x", provider: "claude", cwd: dir } as never, [bot]), null);
});

test("the CLIs run the table under Node's type stripping (bin/bot-dm.mjs, bin/bot-restart.mjs)", () => {
  const out = execFileSync(
    process.execPath,
    ["--no-warnings", "--input-type=module", "-e", `const m = await import(${JSON.stringify(join(import.meta.dirname, "..", "shared", "engines.ts"))}); console.log(m.engineOfProvider("optchat-cc/opus").id)`],
    { encoding: "utf8" },
  );
  assert.equal(out.trim(), "claude-code");
});
