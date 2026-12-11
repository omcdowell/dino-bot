// The app's chat search over a Claude Code or Antigravity bot's whole history (provider `session.search`): a word
// said long ago, past what a reopened chat replays, is found from the bot's OptChat log without opening the chat.
// Regression for "search also still doesnt search bot chat history" (11 Dec): the daemon only saw the chat's
// replayed rows (the newest 400 log entries), and nothing of an archived Claude Code chat.
import { strict as assert } from "node:assert";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { AgyHost } from "../server/agy/engine";
import { createAgyProvider } from "../server/agy/provider";
import { CcHost } from "../server/cc/engine";
import { clearHistorySearchCache, searchBotHistory } from "../server/cc/history-search";
import { createCcProvider } from "../server/cc/provider";

const TMP = join(process.cwd(), ".test-tmp-chs");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const cleanup: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of cleanup) await c().catch(() => {});
  rmSync(TMP, { recursive: true, force: true });
});
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

type Line = { i: number; kind: string; text: string; date: string };

/** A bot folder and its OptChat log: 1,200 entries over three days, "marmalade sandwich" said once, at entry 7. */
function botWithLongLog(root: string, name = "kit") {
  mkdirSync(join(root, "bots", name), { recursive: true });
  writeFileSync(join(root, "bots", name, ".optchat-profile"), `${name}\n`);
  writeFileSync(join(root, "bots", name, ".bot.json"), JSON.stringify({ chat: { provider: "optchat-cc/opus" } }));
  const main = join(root, "oc", "profiles", name, "main");
  mkdirSync(main, { recursive: true });
  const kinds = ["user", "talk", "tool", "echo"];
  const lines: Line[] = [];
  for (let i = 0; i < 1200; i++) {
    const kind = kinds[i % 4]!;
    const text = i === 7 ? "echo nothing" : i === 5 ? "Keep the **marmalade\nsandwich** for the bear." : `${kind} line ${i}`;
    lines.push({ i, kind, text, date: new Date(Date.UTC(2026, 9, 1 + Math.floor(i / 400), 0, 0, i % 400)).toISOString() });
  }
  for (let day = 0; day < 3; day++) {
    const part = lines.slice(day * 400, day * 400 + 400);
    writeFileSync(join(main, `2026-10-0${day + 1}.jsonl`), part.map((l) => JSON.stringify({ ...l, size: l.text.length })).join("\n") + "\n");
  }
  return { bots: join(root, "bots"), oc: join(root, "oc"), main };
}

describe("bot history search", () => {
  it("finds a message from deep in the log, newest first, and skips what the chat rewound past", async () => {
    clearHistorySearchCache();
    const { bots, oc } = botWithLongLog(join(TMP, "deep"));
    const persistence = { version: 1, data: { bot: "kit" } };
    const found = await searchBotHistory({ persistence, query: "marmalade sandwich", botsRoot: bots, optchatHome: oc });
    assert.deepEqual(found, [{ role: "assistant", text: "Keep the **marmalade\nsandwich** for the bear.", at: "2026-10-01T00:00:05.000Z" }]);
    // Case and spacing do not matter; words must come in order.
    assert.equal((await searchBotHistory({ persistence, query: "MARMALADE   Sandwich", botsRoot: bots, optchatHome: oc })).length, 1);
    assert.equal((await searchBotHistory({ persistence, query: "sandwich marmalade", botsRoot: bots, optchatHome: oc })).length, 0);
    // Tool calls and results are not chat text.
    assert.equal((await searchBotHistory({ persistence, query: "echo nothing", botsRoot: bots, optchatHome: oc })).length, 0);
    // Newest first, at most `limit`.
    const users = await searchBotHistory({ persistence, query: "user line", limit: 2, botsRoot: bots, optchatHome: oc });
    assert.deepEqual(users.map((m) => m.text), ["user line 1196", "user line 1192"]);
    // A chat rewound past entry 5 no longer shows it, so it is not found there.
    const rewound = { version: 1, data: { bot: "kit", hidden: [[4, 1200]] } };
    assert.equal((await searchBotHistory({ persistence: rewound, query: "marmalade", botsRoot: bots, optchatHome: oc })).length, 0);
    // An unknown bot, or a folder without a profile, has nothing to find.
    assert.deepEqual(await searchBotHistory({ persistence: { version: 1, data: { bot: "nobody" } }, query: "marmalade", botsRoot: bots, optchatHome: oc }), []);
  });

  it("sees what the bot writes after the first search (today's file is read again when it grows)", async () => {
    clearHistorySearchCache();
    const { bots, oc, main } = botWithLongLog(join(TMP, "grow"));
    const persistence = { version: 1, data: { bot: "kit" } };
    assert.equal((await searchBotHistory({ persistence, query: "quince", botsRoot: bots, optchatHome: oc })).length, 0);
    appendFileSync(join(main, "2026-10-03.jsonl"), JSON.stringify({ i: 1200, kind: "user", text: "any quince left?", size: 16, date: "2026-10-03T09:00:00.000Z" }) + "\n");
    assert.deepEqual(await searchBotHistory({ persistence, query: "quince", botsRoot: bots, optchatHome: oc }), [{ role: "user", text: "any quince left?", at: "2026-10-03T09:00:00.000Z" }]);
  });

  it("reads the profile's active memory (an imported generation), as the engine does", async () => {
    clearHistorySearchCache();
    const root = join(TMP, "generation");
    const { bots, oc } = botWithLongLog(root);
    const generation = "memories/768c4601-f898-4d0e-a1fe-df6cc650014a";
    const genMain = join(oc, "profiles", "kit", generation, "main");
    mkdirSync(genMain, { recursive: true });
    writeFileSync(join(genMain, "2026-11-01.jsonl"), JSON.stringify({ i: 0, kind: "talk", text: "imported: the gooseberry fool", size: 10, date: "2026-11-01T00:00:00Z" }) + "\n");
    writeFileSync(join(oc, "profiles", "kit", "active-memory.json"), JSON.stringify(generation));
    const persistence = { version: 1, data: { bot: "kit" } };
    assert.equal((await searchBotHistory({ persistence, query: "gooseberry", botsRoot: bots, optchatHome: oc })).length, 1);
    assert.equal((await searchBotHistory({ persistence, query: "marmalade", botsRoot: bots, optchatHome: oc })).length, 0);
  });
});

describe("provider session.search", () => {
  it("Claude Code: answers session.search with the deep match, without opening the chat", async () => {
    clearHistorySearchCache();
    const { bots, oc } = botWithLongLog(join(TMP, "cc"));
    const host = new CcHost(join(TMP, "cc", ".cc"));
    const launcher = { ensure: async () => {}, interrupt: async () => {}, running: async () => true };
    const provider = createCcProvider({ host, launcher: launcher as never, botsRoot: bots, optchatHome: oc, models: async () => [] });
    const conn = await provider.connect({ versions: [1], capabilities: ["prompt.message", "session.persistence", "session.search"] });
    cleanup.push(async () => {
      await conn.close();
      await host.close();
    });
    assert.ok(conn.capabilities.includes("session.search"));
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));
    const until = async (pred: () => unknown) => {
      for (let k = 0; k < 200 && !pred(); k++) await tick();
      assert.ok(pred(), JSON.stringify(events.slice(-3)));
    };

    // session.search reads the whole log, without opening a chat or starting the engine. (A reopened chat replays
    // only the newest 400 entries, CcEngine.recent, so the daemon never saw this one.)
    await conn.send({ type: "session.search", requestId: "q1", persistence: { version: 1, data: { bot: "kit" } }, query: "marmalade sandwich" });
    await until(() => events.some((e) => (e as { requestId?: string }).requestId === "q1"));
    assert.equal(host.engines.size, 0, "no engine started");
    const answer = events.find((e) => (e as { requestId?: string }).requestId === "q1");
    assert.deepEqual(answer, { type: "session.search", requestId: "q1", messages: [{ role: "assistant", text: "Keep the **marmalade\nsandwich** for the bear.", at: "2026-10-01T00:00:05.000Z" }] });
  });

  it("Antigravity: answers session.search from the same log", async () => {
    clearHistorySearchCache();
    const { bots, oc } = botWithLongLog(join(TMP, "agy"));
    const host = new AgyHost(join(TMP, "agy", "ah"));
    cleanup.push(() => host.close());
    const provider = createAgyProvider({ host, botsRoot: bots, optchatHome: oc, models: async () => [] });
    const conn = await provider.connect({ versions: [1], capabilities: ["prompt.message", "session.persistence", "session.search"] });
    cleanup.push(() => conn.close());
    assert.ok(conn.capabilities.includes("session.search"));
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));
    await conn.send({ type: "session.search", requestId: "q1", persistence: { version: 1, data: { bot: "kit" } }, query: "marmalade" });
    for (let k = 0; k < 200 && !events.length; k++) await tick();
    assert.equal(events[0]?.type, "session.search");
    assert.equal((events[0] as Extract<ProviderEvent, { type: "session.search" }>).messages.length, 1);
  });
});
