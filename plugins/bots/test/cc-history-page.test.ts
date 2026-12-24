// Pages of a bot's whole log (provider `session.history`): a reopened chat replayed only the newest 400 entries, tool
// calls and results counted, and nothing could reach the rest. Regression for "scrolling up stops after a while".
import { strict as assert } from "node:assert";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { ProviderEvent, ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { AgyHost } from "../server/agy/engine";
import { createAgyProvider } from "../server/agy/provider";
import { CcHost } from "../server/cc/engine";
import { createCcProvider } from "../server/cc/provider";
import { CodexHost } from "../server/codex/engine";
import { createCodexProvider } from "../server/codex/provider";
import { FIRST_PAGE_MESSAGES, readBotHistory, type HistoryPage, type HistorySelector } from "../server/cc/history-page";

const TMP = join(process.cwd(), ".test-tmp-chp");
rmSync(TMP, { recursive: true, force: true });
after(() => rmSync(TMP, { recursive: true, force: true }));

type Line = { kind: string; text: string; receipt?: string };

/** A bot whose log is `lines`, `perFile` to a day file, the first file an import. */
function bot(name: string, lines: Line[], perFile = 300) {
  const botsRoot = join(TMP, name, "bots");
  const optchatHome = join(TMP, name, "oc");
  mkdirSync(join(botsRoot, "kit"), { recursive: true });
  writeFileSync(join(botsRoot, "kit", ".optchat-profile"), "kit\n");
  const main = join(optchatHome, "profiles", "kit", "main");
  mkdirSync(main, { recursive: true });
  for (let at = 0, day = 0; at < lines.length; at += perFile, day++) {
    const file = day === 0 ? "000-import.jsonl" : `${new Date(Date.UTC(2026, 0, day)).toISOString().slice(0, 10)}.jsonl`;
    const part = lines.slice(at, at + perFile).map((l, k) => JSON.stringify({ i: at + k, ...l, size: l.text.length, date: new Date(Date.UTC(2026, 0, 1, 0, 0, at + k)).toISOString() }));
    writeFileSync(join(main, file), part.join("\n") + "\n");
  }
  return (select: HistorySelector, hidden?: Array<[number, number]>) =>
    readBotHistory({ persistence: { version: 1, data: { bot: "kit", ...(hidden ? { hidden } : {}) } }, select, botsRoot, optchatHome });
}

const turn = (n: number, tools: number): Line[] => [
  { kind: "user", text: `question ${n}`, receipt: `r-${n}` },
  ...Array.from({ length: tools }, (_, t) => [
    { kind: "tool", text: `Bash {"command":"run ${n}.${t}"}` },
    { kind: "echo", text: `Bash: out ${n}.${t}` },
  ]).flat(),
  { kind: "talk", text: `answer ${n}` },
];

/** Scrolls from the newest page to the start; every row, oldest first. */
async function scroll(read: (s: HistorySelector) => Promise<HistoryPage>, limit = 40) {
  let page = await read({ before: null, limit });
  let rows = page.rows;
  while (page.older) {
    page = await read({ before: rows[0]!.position.start, limit });
    assert.ok(page.rows.length > 0, "a page with more before it is never empty");
    rows = [...page.rows, ...rows];
  }
  return rows;
}
const label = (r: HistoryPage["rows"][number]) => (r.item as { text?: string }).text ?? (r.item as unknown as { detail: { command: string; output: string } }).detail.command;

describe("bot history pages", () => {
  it("scrolling up reaches entry 0: no gap, no duplicate, in order, results on their calls", async () => {
    const lines = Array.from({ length: 200 }, (_, n) => turn(n, n % 7)).flat();
    const read = bot("whole", lines);
    for (const limit of [1, 7, 40]) {
      const rows = await scroll(read, limit);
      assert.deepEqual(rows.map((r) => r.item.id), lines.flatMap((l, i) => (l.kind === "echo" ? [] : [`m-${i}`])));
      // Dense positions: each row starts where the one before it ended.
      assert.equal(rows[0]!.position.start, 1);
      for (let k = 1; k < rows.length; k++) assert.equal(rows[k]!.position.start, rows[k - 1]!.position.end + 1);
      assert.equal(rows.at(-1)!.position.end, lines.length);
      for (const r of rows)
        if (r.item.type === "tool_call") {
          const d = r.item.detail as { command: string; output: string };
          assert.equal(d.output, d.command.replace("run", "out"));
        }
    }
  });

  it("tool calls do not crowd the messages out of the first page", async () => {
    const page = await bot("crowd", Array.from({ length: 40 }, (_, n) => turn(n, 20)).flat())({ before: null, limit: 40 });
    const messages = page.rows.filter((r) => r.item.type !== "tool_call");
    assert.ok(messages.length >= FIRST_PAGE_MESSAGES, `${messages.length} messages`);
    assert.equal(page.older, true);
  });

  it("a page boundary among parallel calls of one name keeps each result on its call", async () => {
    const many = Array.from({ length: 50 }, (_, t) => t);
    const lines = [
      { kind: "user", text: "go" },
      ...many.map((t) => ({ kind: "tool", text: `Bash {"command":"run ${t}"}` })),
      ...many.map((t) => ({ kind: "echo", text: `Bash: out ${t}` })),
      { kind: "talk", text: "done" },
    ];
    const read = bot("parallel", lines, 30);
    for (let before = 3; before < 52; before += 7) {
      const page = await read({ before, limit: 4 });
      for (const r of page.rows.filter((x) => x.item.type === "tool_call")) assert.equal((r.item as any).detail.output, label(r).replace("run", "out"));
      assert.equal(page.rows.at(-1)!.position.start, before - 1);
    }
  });

  it("a call cut off in one turn does not take the next turn's result", async () => {
    const page = await bot("cut", [{ kind: "user", text: "a" }, { kind: "tool", text: 'Bash {"command":"lost"}' }, { kind: "talk", text: "stopped" }, ...turn(1, 1)])({ before: null, limit: 40 });
    assert.deepEqual(page.rows.filter((r) => r.item.type === "tool_call").map((r) => (r.item as any).detail.output), [undefined, "out 1.0"]);
  });

  it("what the chat rewound past stays out, and leaves no hole", async () => {
    const lines = Array.from({ length: 60 }, (_, n) => turn(n, 2)).flat();
    const read = bot("rewound", lines, 50);
    const hidden: Array<[number, number]> = [[60, 90]];
    const rows = await scroll((s) => read(s, hidden), 9);
    assert.deepEqual(rows.map((r) => r.item.id), lines.flatMap((l, i) => (l.kind === "echo" || (i >= 60 && i < 90) ? [] : [`m-${i}`])));
    for (let k = 1; k < rows.length; k++) assert.equal(rows[k]!.position.start, rows[k - 1]!.position.end + 1);
  });

  it("messages from the start for search and the prompt list, and rows by id for full bodies", async () => {
    const lines = Array.from({ length: 100 }, (_, n) => turn(n, 3)).flat();
    const read = bot("forward", lines);
    const seen: string[] = [];
    let after = 0;
    for (;;) {
      const page = await read({ after, limit: 30, roles: ["user"] });
      seen.push(...page.rows.map(label));
      if (!page.newer) break;
      after = page.rows.at(-1)!.position.start;
    }
    assert.deepEqual(seen, Array.from({ length: 100 }, (_, n) => `question ${n}`));
    const { rows } = await read({ ids: ["m-1", "m-793", "m-2", "nope", "m-99999"] });
    // m-2 is a result, m-99999 past the end: neither is a row.
    assert.deepEqual(rows.map((r) => r.item.id), ["m-1", "m-793"]);
    assert.equal((rows[0]!.item as any).detail.output, "out 0.0");
    assert.equal((rows[1]!.item as any).detail.output, "out 99.0");
    assert.equal((await read({ after: 0, limit: 1, roles: ["user"] })).rows[0]!.item.type === "user_message" && (await read({ after: 0, limit: 1 })).rows[0]!.timestamp, "2026-01-01T00:00:00.000Z");
  });

  it("an empty log, and a bot without one, have an empty page", async () => {
    assert.deepEqual(await bot("empty", [])({ before: null, limit: 40 }), { rows: [], older: false, newer: false });
  });
});

describe("every engine's chat over one log", () => {
  const lines = Array.from({ length: 300 }, (_, n) => turn(n, 2)).flat();
  const none = { ensure: async () => {}, interrupt: async () => {}, running: async () => true };
  type Host = { engines: Map<string, unknown>; close(): Promise<void> };
  const engines: Array<[string, (dir: string, o: { botsRoot: string; optchatHome: string }) => { host: Host; provider: ProviderRegistration }]> = [
    ["Claude Code", (dir, o) => {
      const host = new CcHost(join(dir, "cc"));
      return { host, provider: createCcProvider({ host, launcher: none as never, models: async () => [], ...o }) };
    }],
    ["Codex", (dir, o) => {
      const host = new CodexHost(join(dir, "cx"));
      return { host, provider: createCodexProvider({ host, models: async () => [], ...o }) };
    }],
    ["Antigravity", (dir, o) => {
      const host = new AgyHost(join(dir, "ah"));
      return { host, provider: createAgyProvider({ host, models: async () => [], ...o }) };
    }],
  ];
  for (const [name, create] of engines)
    it(`${name}: reads older pages without an engine; a chat opens with the newest page, positions and all`, async () => {
      // A short name: a socket's path has at most 107 bytes.
      const dir = join(TMP, name[0]! + name[1]!);
      bot(name[0]! + name[1]!, lines);
      // Its memory tree, built: an engine that opens the log has no summaries to make.
      const nodes: string[] = [];
      for (let l = 0; 2 ** l <= lines.length; l++) for (let i = 0; (i + 1) * 2 ** l <= lines.length; i++) nodes.push(JSON.stringify({ l, i, text: `part ${l}.${i}` }));
      mkdirSync(join(dir, "oc", "profiles", "kit", "tree"), { recursive: true });
      writeFileSync(join(dir, "oc", "profiles", "kit", "tree", "2026-01-01.jsonl"), nodes.join("\n") + "\n");
      const { host, provider } = create(dir, { botsRoot: join(dir, "bots"), optchatHome: join(dir, "oc") });
      const conn = await provider.connect({ versions: [1], capabilities: ["prompt.message", "session.persistence", "session.history"] } as never);
      const events: ProviderEvent[] = [];
      const waiting: Array<() => void> = [];
      conn.onEvent((e) => {
        events.push(e);
        for (const check of waiting) check();
      });
      const reply = <T extends ProviderEvent["type"]>(type: T) =>
        new Promise<Extract<ProviderEvent, { type: T }>>((resolve, reject) => {
          const check = () => {
            const e = events.find((x) => x.type === type || x.type === "request.failed");
            if (e?.type === "request.failed") reject(new Error(e.error.message));
            else if (e) resolve(e as Extract<ProviderEvent, { type: T }>);
          };
          waiting.push(check);
          check();
        });
      try {
        assert.ok(conn.capabilities.includes("session.history"));
        await conn.send({ type: "session.history", requestId: "h", persistence: { version: 1, data: { bot: "kit" } }, select: { before: 13, limit: 5 } });
        const { page } = await reply("session.history");
        assert.deepEqual(page.rows.map((r) => r.item.id), ["m-5", "m-6", "m-7", "m-9", "m-11"]);
        assert.equal(host.engines.size, 0, "no engine started");

        await conn.send({ type: "session.open", requestId: "o", sessionId: "s", history: "replay", config: { cwd: join(dir, "bots", "kit") } } as never);
        assert.equal((await reply("session.ready")).older, true);
        const rows = events.filter((e) => e.type === "timeline.item");
        assert.equal(rows.length, 200);
        assert.equal(rows.at(-1)!.position!.end, lines.length);
        for (let k = 1; k < rows.length; k++) assert.equal(rows[k]!.position!.start, rows[k - 1]!.position!.end + 1);
      } finally {
        await conn.close();
        await host.close();
      }
    });
});
