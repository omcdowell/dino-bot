// A generated data root for start-path tests: a bots tree of `files` files (names and a few bytes
// each, no real memory), plus a handful of chats and a ledger so the index has every table.
// Deterministic: the same arguments give the same tree. Shaped like a real bots root: a few bots,
// each with nested memory, notes and session folders of 1-40 files.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const put = (p, s) => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, s);
};

/** Writes the tree under `root` (a DINOBOT_HOME); returns { botsRoot, files }. */
export function makeBotsTree(root, { files = 50_000, bots = 12 } = {}) {
  const botsRoot = join(root, "data", "bots");
  let n = 0;
  let dir = 0;
  outer: for (;;) {
    for (let b = 0; b < bots; b++) {
      const sub = ["memory", "notes", "sessions", "research", ".agents/skills"][dir % 5];
      const d = join(botsRoot, `bot-${String(b).padStart(2, "0")}`, sub, `d${String(dir).padStart(4, "0")}`);
      mkdirSync(d, { recursive: true });
      const k = 1 + ((dir * 7 + b * 3) % 40);
      for (let i = 0; i < k; i++) {
        writeFileSync(join(d, `f${i}.md`), `n${n}\n`);
        if (++n >= files) break outer;
      }
    }
    dir++;
  }
  // Chats, records and a ledger (the other tables of the index).
  for (let c = 0; c < 6; c++) {
    const id = `chat-${c}`;
    const bot = `bot-${String(c % bots).padStart(2, "0")}`;
    put(join(root, "data", "chats", id, "meta.json"), JSON.stringify({ title: `Chat ${c}`, bot, engine: "claude", cwd: join(botsRoot, bot), createdAt: "2026-01-01T00:00:00.000Z" }));
    put(join(root, "data", "chats", id, "log.jsonl"), [0, 1, 2].map((s) => `${JSON.stringify({ seq: s, kind: s % 2 ? "assistant" : "user", ts: `2026-01-01T00:00:0${s}.000Z`, text: `message ${s} of ${id} about otters` })}\n`).join(""));
  }
  put(join(root, "data", "ledger", "usage-2026-01.jsonl"), [0, 1, 2].map((u) => `${JSON.stringify({ id: `u${u}`, ts: "2026-01-01T00:00:00.000Z", chat: `chat-${u}`, bot: "bot-00", engine: "claude", input: 10, output: 5, costUsd: 0.01 })}\n`).join(""));
  return { botsRoot, files: n };
}
