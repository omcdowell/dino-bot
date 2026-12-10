// Bots on Claude Code: two Paseo chats on one bot (a scheduled run's agent and the side agent that names its
// workspace, both in the bot's folder) share the bot's one Claude Code. Each chat's turn ends in that chat, by
// its own turn id, whichever chat was opened or prompted last.
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { CcEngine, CcHost } from "../server/cc/engine";
import type { CcDelivery } from "../server/cc/deliver";
import type { MemoryHost } from "../server/cc/memory-host";
import { createCcProvider } from "../server/cc/provider";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";

// In the system temp folder, as the other cc tests: the profile lock socket under it (…/oc-N/profiles/kit/lock.sock)
// must stay within the 108-byte Unix socket path limit, whatever folder the repo is checked out in. Under the
// checkout it did not: the merge worktree's path made it 108 bytes, the lock failed and no chat opened.
const TMP = mkdtempSync(join(tmpdir(), "cc-turns-"));
const hosts: CcHost[] = [];
after(async () => {
  for (const h of hosts) await h.close();
  rmSync(TMP, { recursive: true, force: true });
});
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await tick(5);
  }
}
const q = new URLSearchParams();

/** The TUI under herdr (as in cc-turn-state.test.ts): a typed text starts a turn the inbox mod's hook reports. */
class FakeTui implements CcDelivery {
  st = "idle";
  typed: string[] = [];
  engine!: CcEngine;
  /**
   * The SDK runtime instead: it delivers by itself (sdk-runtime.ts attach and flush), one at a time while Claude Code is
   * idle; Claude Code's command_lifecycle start is the ack by id, and the turn is reported with origin sdk.
   */
  sdk = false;
  private host: MemoryHost | null = null;
  private sending = false;
  selfAck() {
    return this.sdk;
  }
  attach(h: MemoryHost) {
    this.host = h;
    return () => void (this.host === h && (this.host = null));
  }
  async flush() {
    const h = this.host;
    if (!this.sdk || !h || this.sending || h.turn.running || h.turn.compactDue) return;
    const item = h.items.find((i) => i.state === "queued");
    if (!item) return;
    item.state = "delivering";
    this.sending = true;
    this.typed.push(item.text);
    setTimeout(() => {
      this.sending = false;
      if (item.state !== "delivering") return;
      this.st = "working";
      void this.engine.handle("POST", "/turn", q, { running: true, text: item.text, origin: "sdk", into: false });
      item.state = "submitted";
      Object.assign(h.turn, { running: true, since: Date.now() });
      h.saveInbox();
      h.emit({ type: "started", id: item.id, text: item.text });
    }, 3);
  }
  async state() {
    return this.st;
  }
  async sessionFile() {
    return null;
  }
  async clear() {}
  async prompt(text: string) {
    this.typed.push(text);
    setTimeout(() => {
      this.st = "working";
      void this.engine.handle("POST", "/turn", q, { running: true, typed: true, text, origin: "composer" });
    }, 3);
    return { ok: true as const };
  }
  /** The turn ends; its transcript is logged (the inbox mod's /append), which lets the next message go. */
  async end(body: Record<string, unknown>, answer = "ok") {
    this.st = "idle";
    await this.engine.handle("POST", "/turn", q, { running: false, ...body });
    await this.engine.handle("POST", "/append", q, { messages: [{ kind: "user", text: this.typed.at(-1) }, { kind: "talk", text: answer }] });
  }
}

let n = 0;
async function makeBot(opts: { sdk?: boolean } = {}) {
  const root = join(TMP, `bots-${++n}`);
  mkdirSync(join(root, "kit"), { recursive: true });
  writeFileSync(join(root, "kit", ".optchat-profile"), "kit\n");
  const host = new CcHost(join(root, ".cc"));
  hosts.push(host);
  const tui = new FakeTui();
  tui.sdk = opts.sdk === true;
  const keys: string[] = [];
  const launcher = {
    ensure: async () => {},
    restart: async () => {},
    running: async () => true,
    interrupt: async () => {
      keys.push("escape");
      if (tui.st !== "working") return;
      await tui.end({ answered: false, reason: "aborted" });
    },
    delivery: () => tui,
  };
  const provider = createCcProvider({ host, launcher: launcher as any, botsRoot: root, optchatHome: join(TMP, `oc-${n}`) });
  const conn = await provider.connect({ versions: [1], capabilities: ["prompt.message", "session.persistence", "session.configure"] });
  const events: ProviderEvent[] = [];
  conn.onEvent((ev) => events.push(ev));
  const open = async (sessionId: string, persist = true) => {
    await conn.send({ type: "session.open", requestId: `o-${sessionId}`, sessionId, history: "skip", config: { cwd: join(root, "kit"), env: {}, mcpServers: {}, settings: {}, persist } });
    if (!persist) return;
    await until(() => events.some((ev) => ev.type === "session.ready" && ev.sessionId === sessionId));
    tui.engine = host.engines.get("kit")!;
  };
  const send = (sessionId: string, id: string, text: string) =>
    conn.send({ type: "session.prompt", sessionId, prompt: { clientMessageId: id, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] } } });
  /** Each session's turn events, as `turnId:state`. */
  const turns = (sessionId: string) => events.flatMap((ev) => (ev.type === "session.turn" && ev.sessionId === sessionId ? [`${ev.turnId}:${ev.state}`] : []));
  const answers = (sessionId: string) =>
    events.flatMap((ev) => (ev.type === "timeline.item" && ev.sessionId === sessionId && ev.item.type === "assistant_message" ? [(ev.item as any).text] : []));
  const step = (answer: string) => tui.engine.handle("POST", "/event", q, { type: "step", answer });
  return { conn, tui, keys, open, send, turns, answers, step, events };
}

for (const runtime of ["tui", "sdk"] as const)
describe(`SH2 (${runtime}): a scheduled run's turn ends in its own chat, though the workspace-naming chat was opened and prompted after it`, () => {
  const bot = () => makeBot({ sdk: runtime === "sdk" });
  it("run first, naming second (the order of the hung runs): each chat gets its own completion and answer", async () => {
    const { tui, open, send, turns, answers, step } = await bot();
    await open("run");
    await send("run", "r1", "Reply leads filter");
    await open("name"); // the branch-name generator's side agent, same bot folder
    await send("name", "n1", "Generate a title and a git branch name");
    await until(() => tui.typed.length === 1 && tui.st === "working");
    await step("FINAL done");
    await tui.end({ answered: true, reason: "answer" });
    await until(() => tui.typed.length === 2 && tui.st === "working");
    await step('{"title":"t","branch":"b"}');
    await tui.end({ answered: true, reason: "answer" });
    await tick(30);
    assert.deepEqual(turns("run"), ["r1:started", "r1:completed"]);
    assert.deepEqual(turns("name"), ["n1:started", "n1:completed"]);
    assert.deepEqual(answers("run"), ["FINAL done"]);
    assert.deepEqual(answers("name"), ['{"title":"t","branch":"b"}']);
  });

  it("naming first, run second (the order of the run that finished): the same", async () => {
    const { tui, open, send, turns, answers, step } = await bot();
    await open("run");
    await open("name");
    await send("name", "n1", "Generate a title and a git branch name");
    await send("run", "r1", "Reply leads filter");
    await until(() => tui.typed.length === 1 && tui.st === "working");
    await step('{"title":"t","branch":"b"}');
    await tui.end({ answered: true, reason: "answer" });
    await until(() => tui.typed.length === 2 && tui.st === "working");
    await step("FINAL done");
    await tui.end({ answered: true, reason: "answer" });
    await tick(30);
    assert.deepEqual(turns("run"), ["r1:started", "r1:completed"]);
    assert.deepEqual(turns("name"), ["n1:started", "n1:completed"]);
    assert.deepEqual(answers("run"), ["FINAL done"]);
    assert.deepEqual(answers("name"), ['{"title":"t","branch":"b"}']);
  });

  it("a chat opened while another chat's turn runs does not take that turn's end", async () => {
    const { tui, open, send, turns, step, conn } = await bot();
    await open("run");
    await send("run", "r1", "Reply leads filter");
    await until(() => tui.st === "working");
    await open("name");
    await step("FINAL done");
    await tui.end({ answered: true, reason: "answer" });
    await tick(30);
    assert.deepEqual(turns("run"), ["r1:started", "r1:completed"]);
    assert.deepEqual(turns("name"), []);
    // The naming chat closes (the side agent is done): the run's chat still shows the bot's next turns.
    await conn.send({ type: "session.close", requestId: "c", sessionId: "name" });
    await send("run", "r2", "again");
    await until(() => tui.st === "working");
    await tui.end({ answered: true, reason: "answer" });
    await tick(30);
    assert.deepEqual(turns("run"), ["r1:started", "r1:completed", "r2:started", "r2:completed"]);
  });

  it("a second chat opened mid-turn, its message canceled and the chat closed: the first chat's turn still ends there (Bitzer)", async () => {
    const { tui, open, send, turns, conn, events } = await bot();
    await open("fc");
    await send("fc", "f1", "set up a new bot");
    await until(() => tui.st === "working");
    await open("other"); // a second Paseo agent on the same bot's Claude Code
    await send("other", "o1", "hello");
    await conn.send({ type: "session.interrupt", requestId: "i", sessionId: "other" });
    await until(() => turns("other").includes("o1:canceled"));
    await conn.send({ type: "session.close", requestId: "c", sessionId: "other" });
    await until(() => events.some((ev) => ev.type === "session.closed" && ev.sessionId === "other"));
    await tui.end({ answered: true, reason: "answer" });
    await tick(30);
    assert.deepEqual(turns("fc"), ["f1:started", "f1:completed"]);
    assert.deepEqual(tui.typed, ["set up a new bot"]);
  });

  it("a turn no chat sent (a bot DM, typed in the terminal) shows in the bot's chat once the naming chat has closed", async () => {
    const { tui, open, send, turns, conn } = await bot();
    await open("run");
    await open("name");
    await send("name", "n1", "Generate a title");
    await until(() => tui.st === "working");
    await tui.end({ answered: true, reason: "answer" });
    await conn.send({ type: "session.close", requestId: "c", sessionId: "name" });
    tui.engine.enqueue("[dm 01J from ada] ping", "dm1");
    await until(() => turns("run").length === 1);
    await tui.end({ answered: true, reason: "answer" });
    await tick(30);
    assert.deepEqual(turns("run").map((t) => t.split(":")[1]), ["started", "completed"]);
  });
});

describe("SH2: Paseo's throwaway side agents (title and branch name) do not go into the bot's Claude Code", () => {
  it("a session that is not persisted is refused, so Paseo uses its next provider; the bot's chat goes on", async () => {
    const { tui, open, send, turns, events } = await makeBot();
    await open("run");
    await open("name", false);
    await until(() => events.some((ev) => ev.type === "request.failed" && ev.requestId === "o-name"));
    assert.match((events.find((ev) => ev.type === "request.failed" && ev.requestId === "o-name") as any).error.message, /throwaway/);
    assert.ok(!events.some((ev) => ev.type === "session.opened" && ev.sessionId === "name"));
    await send("run", "r1", "Reply leads filter");
    await until(() => tui.st === "working");
    await tui.end({ answered: true, reason: "answer" });
    await tick(30);
    assert.deepEqual(tui.typed, ["Reply leads filter"]);
    assert.deepEqual(turns("run"), ["r1:started", "r1:completed"]);
  });
});
