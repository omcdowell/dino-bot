// Bots on Claude Code: every message is typed into the bot's TUI with `herdr agent prompt` (server/cc/deliver.ts),
// behind an idle gate, with an ack from the inbox mod's prompt.submit hook. The TUI and herdr are played by FakeTui.
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { CcEngine, CcHost, type CcEvent } from "../server/cc/engine";
import { deliveryId, guardLeading, isBotTraffic, MAX_TYPED_BYTES, normalise, sameText, transcriptHas, typedText, unwrapPasted, type CcDelivery } from "../server/cc/deliver";
import { CcLauncher, clearKeys } from "../server/cc/launch";
import { createCcProvider } from "../server/cc/provider";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";

const TMP = mkdtempSync(join(tmpdir(), "cc-deliver-"));
const open: CcEngine[] = [];
after(async () => {
  for (const e of open) await e.close();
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

/**
 * Claude Code's TUI under herdr: `state` as herdr reports it; a typed text starts a turn and, unless `ack` is off,
 * the inbox mod's hook reports it (POST /turn typed). herdr refuses a blocked agent before typing.
 */
class FakeTui implements CcDelivery {
  st = "idle";
  typed: string[] = [];
  cleared = 0;
  refuse: string[] = [];
  ack = true;
  transcript: string | null = null;
  /** What sits in the composer: typing adds to it, Enter submits it all (Claude Code puts a stopped prompt back here). */
  composer = "";
  /** The prompt of the turn running (what a Stop before any answer puts back in the composer). */
  submitted = "";
  /** What the TUI makes of a typed text (Claude Code keeps it; a test may change it). */
  shown = (t: string) => t;
  engine!: CcEngine;
  async state() {
    return this.st;
  }
  async sessionFile() {
    return this.transcript;
  }
  async clear() {
    this.cleared++;
    this.composer = "";
  }
  async prompt(text: string) {
    const code = this.refuse.shift() ?? (this.st === "blocked" ? "agent_blocked" : this.st === "gone" ? "agent_not_found" : "");
    if (code) return { ok: false as const, code };
    this.typed.push(text);
    const sent = this.composer + text;
    this.composer = "";
    this.submitted = sent;
    // Not acked: as if the Enter was lost (the text sits in the composer, the TUI idle).
    if (!this.ack) return { ok: true as const };
    this.st = "working";
    setTimeout(() => void this.engine.handle("POST", "/turn", q, { running: true, typed: true, text: this.shown(sent), origin: "composer" }), 3);
    return { ok: true as const };
  }
  /**
   * Esc before the turn has any answer, as Claude Code 2.1.327 does it (reproduced): the turn ends aborted, its prompt
   * leaves the conversation and goes back in the composer; the trigger mod's compaction then has nothing of it.
   */
  async stopBeforeAnswer() {
    this.composer = this.submitted;
    this.st = "idle";
    await this.engine.handle("POST", "/turn", q, { running: false, answered: false, reason: "aborted" });
    await this.engine.handle("POST", "/append", q, { messages: [] });
  }
  /** The turn ends (answered: the view mod logs it at the compaction that follows). */
  async finish(answered = true) {
    this.st = "done";
    await this.engine.handle("POST", "/turn", q, { running: false, answered, reason: answered ? "answer" : "aborted" });
  }
  /** The view mod's compaction: logs the turn's user text (as Claude Code kept it) and an answer. */
  async compact(user: string) {
    await this.engine.handle("POST", "/append", q, { messages: [{ kind: "user", text: user.trim() }, { kind: "talk", text: "ok" }] });
  }
}

/**
 * Claude Code 2.1.332+ with nonessential traffic off (as bots run it), reproduced: a typed (pasted) text over 800
 * characters, or with more than 2 newlines, reaches the prompt.submit hook and the transcript wrapped in a
 * pasted_content block; the id is per session, the same for every message.
 */
const PASTE_ID = "c3bc";
const ccWraps = (t: string) => t.length > 800 || (t.match(/\n/g)?.length ?? 0) > 2;
const ccShown = (t: string) => (ccWraps(t) ? `\n\n<pasted_content id="${PASTE_ID}">\n${t}\n</pasted_content id="${PASTE_ID}">\n` : t);

let n = 0;
async function setup(opts: { ackMs?: number; maxTyped?: number } = {}) {
  const tui = new FakeTui();
  const e = await CcEngine.open(`b${++n}`, join(TMP, `p${n}`), { delivery: tui, tickMs: 5, ackMs: opts.ackMs ?? 150, maxTyped: opts.maxTyped });
  tui.engine = e;
  open.push(e);
  const events: CcEvent[] = [];
  e.onEvent((ev) => events.push(ev));
  const started = () => events.flatMap((ev) => (ev.type === "started" ? [ev.id] : []));
  return { e, tui, events, started, dir: join(TMP, `p${n}`) };
}

describe("typed text: normalised and guarded", () => {
  it("normalises as the TUI would: CR/CRLF to LF, tab to 4 spaces, NFC, no control characters", () => {
    assert.equal(normalise("a\r\nb\rc"), "a\nb\nc");
    assert.equal(normalise("x\ty"), "x    y");
    assert.equal(normalise("cafe\u0301"), "caf\u00e9");
    assert.equal(normalise("red \u001b[31mtext\u001b[0m ^C\u0003 \u0015x\u007f\u0085"), "red [31mtext[0m ^C x");
    const kept = "emoji 🦖, 中文, עברית, “quotes”, trailing \\\n\n  indented";
    assert.equal(normalise(kept), kept);
  });

  it("a leading / (command), ! (bash mode), - (herdr option) or other punctuation gets a space; labels and words do not", () => {
    assert.equal(guardLeading("/compact now"), " /compact now");
    assert.equal(guardLeading("!rm -rf x"), " !rm -rf x");
    assert.equal(guardLeading("--wait"), " --wait");
    for (const c of ["#", "&", "@", "?", "*", ">", "~", "$", "%", ":", "\\", "^", "|", "{", "]"]) assert.equal(guardLeading(`${c}x`), ` ${c}x`, c);
    assert.equal(guardLeading("\n  /help"), " /help"); // trimmed first
    for (const t of ["[dm 01J from ada] hi", "[room g to kit msgs=1 hop=0]", "(aside)", '"quoted"', "hello", "Ünïcode", "42"]) assert.equal(guardLeading(t), t);
  });

  it("the label prefix survives typing, the body is normalised; bot traffic is told by its label", () => {
    const dm = "[dm 01JABC from ada re 01JXYZ hop=1]\nsubject: x\n\tindented\r\nbody";
    const t = typedText(dm, "i1", join(TMP, "spill"));
    assert.ok(t.startsWith("[dm 01JABC from ada re 01JXYZ hop=1]\n"));
    assert.equal(t, "[dm 01JABC from ada re 01JXYZ hop=1]\nsubject: x\n    indented\nbody");
    const room = "[room alarm-clock task from user msg 01M0001]\ntask: write";
    assert.equal(typedText(room, "i2", join(TMP, "spill")), room);
    assert.ok(isBotTraffic(dm) && isBotTraffic(room));
    assert.ok(!isBotTraffic("hi there") && !isBotTraffic("about [dm 1 from x]"));
  });

  it("a text over the limit goes in a file; the typed pointer keeps the label", () => {
    const body = "[dm 01J from ada]\n" + "x".repeat(MAX_TYPED_BYTES + 10);
    const t = typedText(body, "big/1", join(TMP, "spill"));
    assert.ok(Buffer.byteLength(t) < 1000);
    const file = /it is in (\S+)\. Read/.exec(t)![1]!;
    assert.match(t, /^\[dm 01J from ada\]\n\(This message is \d+ bytes, too long to type/);
    assert.equal(readFileSync(file, "utf8"), body);
  });

  it("an ack matches the typed text (also behind a new session's view); the transcript is searched from the typing", () => {
    assert.ok(sameText(" /compact now", " /compact now"));
    assert.ok(sameText("<chat>\nview\n</chat>\n\nhello", "hello"));
    assert.ok(!sameText("hello there", "hello"));
    const f = join(TMP, "t.jsonl");
    const at = (ms: number) => new Date(ms).toISOString();
    writeFileSync(
      f,
      [
        JSON.stringify({ type: "user", timestamp: at(1000), message: { role: "user", content: "old hello" } }),
        JSON.stringify({ type: "user", timestamp: at(60_000), message: { role: "user", content: [{ type: "text", text: "[dm 1 from a]\n    hi" }] } }),
        // As Claude Code 2.1.323 writes a message typed into a running turn.
        JSON.stringify({ type: "attachment", timestamp: at(61_000), attachment: { type: "queued_command", prompt: "[dm 2 from a] mid", commandMode: "prompt", origin: { kind: "human" } } }),
        "not json",
      ].join("\n"),
    );
    assert.equal(transcriptHas(f, "[dm 1 from a]\n\thi", 59_000), "user");
    assert.equal(transcriptHas(f, "[dm 2 from a] mid", 59_000), "queued");
    assert.equal(transcriptHas(f, "old hello", 59_000), null); // before the typing
    assert.equal(transcriptHas(join(TMP, "none.jsonl"), "x", 0), null);
  });
});

describe("pasted_content: Claude Code wraps a long or multi-line typed text", () => {
  const dm = (body: string) => `[dm 01M8T84H from ada re 01M8T7ZZ hop=1]\n${body}`;
  it("unwraps any id, no id, nested blocks and whitespace variants; text without the tags is unchanged", () => {
    assert.equal(unwrapPasted(ccShown("a\nb\nc\nd")).trim(), "a\nb\nc\nd");
    assert.equal(unwrapPasted('<pasted_content id="ffff">\nx\n</pasted_content id="ffff">').trim(), "x");
    assert.equal(unwrapPasted("<pasted_content>\nx\n</pasted_content>").trim(), "x");
    assert.equal(unwrapPasted('<pasted_content  id = "a1" >\r\nx\r\n</pasted_content id="a1" >').trim(), "x");
    assert.equal(unwrapPasted('<pasted_content id="a">\n<pasted_content id="b">\nx\n</pasted_content id="b">\n</pasted_content id="a">').trim(), "x");
    assert.equal(unwrapPasted("about <pasted_content tags> in prose"), "about <pasted_content tags> in prose");
    assert.equal(unwrapPasted("plain\ntext"), "plain\ntext");
  });

  it("the delivery id is the header's: a DM's id, a room message's msg id; none for plain text", () => {
    assert.equal(deliveryId(dm("hi")), "01M8T84H");
    assert.equal(deliveryId(ccShown(dm("a\nb\nc\nd"))), "01M8T84H");
    assert.equal(deliveryId("<chat>\nview\n</chat>\n\n" + dm("x")), "01M8T84H");
    assert.equal(deliveryId("[room alarm-clock task from user msg 01M0001]\ntask: write"), "01M0001");
    assert.equal(deliveryId("[room g to kit msgs=1 hop=0]\n..."), null);
    assert.equal(deliveryId("hello [dm 01X from a]"), null);
  });

  it("sameText: a wrapped text is the item's (any id, behind a view); a different message with the same paste id is not", () => {
    const long = "y".repeat(900);
    assert.ok(sameText(ccShown(long), long));
    assert.ok(sameText(`<chat>\nv\n</chat>\n${ccShown("a\nb\nc\nd")}`, "a\nb\nc\nd"));
    assert.ok(!sameText(ccShown("z".repeat(900)), long));
    // The delivery id matches, whatever Claude Code did to the body.
    assert.ok(sameText(ccShown(dm("body\n\n\nchanged")), dm("body\n\n\noriginal")));
    assert.ok(!sameText(ccShown(dm("a\nb\nc")), "[dm 01OTHER from ada]\na\nb\nc"));
    // Short and single-line: unchanged.
    assert.ok(sameText("hello", "hello") && !sameText("hello there", "hello"));
  });

  it("transcriptHas finds a wrapped user message and a wrapped queued one", () => {
    const f = join(TMP, "wrapped.jsonl");
    const now = new Date().toISOString();
    const body = dm("line 1\nline 2\nline 3\nline 4");
    writeFileSync(
      f,
      [
        JSON.stringify({ type: "user", timestamp: now, message: { role: "user", content: ccShown(body) } }),
        JSON.stringify({ type: "attachment", timestamp: now, attachment: { type: "queued_command", prompt: ccShown("q".repeat(850)) } }),
      ].join("\n"),
    );
    assert.equal(transcriptHas(f, body, Date.now() - 1000), "user");
    assert.equal(transcriptHas(f, "q".repeat(850), Date.now() - 1000), "queued");
  });

  // The Scrooge cases (Claude Code 2.1.332): 545 and 745 bytes acked; 951 and 1120 bytes, and a 640-char multi-line DM, were typed 3 times.
  for (const [name, text] of [
    ["single line, 800 chars (just under: not wrapped)", "a".repeat(800)],
    ["single line, 801 chars (just over: wrapped)", "b".repeat(801)],
    ["single line, 1120 chars", "c".repeat(1120)],
    ["multi-line DM, 640 chars (wrapped by its lines)", dm(Array.from({ length: 8 }, (_, i) => `line ${i} ` + "w".repeat(70)).join("\n")).slice(0, 640)],
    ["plain multi-line, short (no header: matched by its text)", "one\ntwo\nthree\nfour"],
    ["two newlines, short (not wrapped)", "a\nb\nc"],
    ["short single line", "hello there"],
  ] as const)
    it(`${name}: acked the first time, typed once, logged with its receipt`, async () => {
      const { e, tui, started, dir } = await setup({ ackMs: 60 });
      tui.shown = ccShown;
      e.enqueue(text, "w1");
      await until(() => started().length === 1);
      assert.deepEqual(started(), ["w1"]);
      await tui.finish();
      await tui.compact(tui.shown(text));
      assert.equal(e.memory.root[0]!.receipt, "w1");
      assert.equal(e.memory.root[0]!.text, text);
      assert.equal(e.queued, 0);
      await tick(150);
      assert.equal(tui.typed.length, 1);
      assert.equal(tui.cleared, 0);
      const log = readFileSync(join(dir, "cc-delivery.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).ev);
      assert.deepEqual(log, ["queued", "typed", "acked"]);
    });

  it("a lost ack of a wrapped text: found in the transcript, not typed again", async () => {
    const { e, tui, started } = await setup({ ackMs: 60 });
    tui.ack = false;
    const file = join(TMP, "lost-wrapped.jsonl");
    writeFileSync(file, "");
    tui.transcript = file;
    const text = dm("x\ny\nz\nw");
    e.enqueue(text, "lw1");
    await until(() => tui.typed.length === 1);
    writeFileSync(file, JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { role: "user", content: ccShown(text) } }) + "\n");
    await until(() => started().includes("lw1"));
    await tick(150);
    assert.equal(tui.typed.length, 1);
    assert.equal(tui.cleared, 0);
  });

  it("a typed prompt the engine could not match, and no transcript: never typed again (no duplicate)", async () => {
    const { e, tui, events } = await setup({ ackMs: 40 });
    tui.shown = (t) => `${t}\n(something Claude Code added)`;
    e.enqueue("hello bot", "u9");
    await until(() => tui.typed.length === 1);
    await tui.finish();
    await until(() => events.some((ev) => ev.type === "merged" || ev.type === "undelivered"), 4000);
    await tick(150);
    assert.equal(tui.typed.length, 1);
    assert.equal(tui.cleared, 0);
    assert.ok(!events.some((ev) => ev.type === "undelivered"));
    assert.equal(e.queued, 0);
  });
});

describe("delivery: typed behind the idle gate, acked by the hook", () => {
  it("an idle TUI gets the item typed once; the hook's ack starts the turn with the item's id (no second 'typed' row)", async () => {
    const { e, tui, started, dir } = await setup();
    e.enqueue("hello there", "m1");
    await until(() => started().length === 1);
    assert.deepEqual(tui.typed, ["hello there"]);
    assert.deepEqual(started(), ["m1"]);
    await tui.finish();
    await tui.compact("hello there");
    assert.equal(e.memory.root[0]!.receipt, "m1");
    assert.equal(e.queued, 0);
    await tick(50);
    assert.equal(tui.typed.length, 1);
    const log = readFileSync(join(dir, "cc-delivery.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).ev);
    assert.deepEqual(log, ["queued", "typed", "acked"]);
  });

  it("never types mid-turn or before the turn's compaction; one item at a time", async () => {
    const { e, tui, started } = await setup();
    e.enqueue("first", "a");
    e.enqueue("second", "b");
    await until(() => started().length === 1);
    await tick(60);
    assert.deepEqual(tui.typed, ["first"]); // b waits for a's turn
    await tui.finish(true);
    await tick(60);
    assert.deepEqual(tui.typed, ["first"]); // answered: waits for the compaction
    await tui.compact("first");
    await until(() => started().length === 2);
    assert.deepEqual(tui.typed, ["first", "second"]);
  });

  it("a turn the TUI started itself (typed in the terminal, a task notification) holds the inbox; herdr 'working' too", async () => {
    const { e, tui, started } = await setup();
    await e.handle("POST", "/turn", q, { running: true, typed: true, text: "<task-notification>x</task-notification>", origin: "task-notification" });
    e.enqueue("[dm 1 from ada] hi", "d1");
    await tick(60);
    assert.deepEqual(tui.typed, []);
    tui.st = "working"; // the engine thinks the turn ended, herdr still sees it working
    await tui.finish(false);
    await tui.compact("<task-notification>x</task-notification>"); // the trigger mod's compaction, after every turn
    tui.st = "working";
    await tick(60);
    assert.deepEqual(tui.typed, []);
    tui.st = "idle";
    await until(() => started().includes("d1"), 3000);
    assert.deepEqual(tui.typed, ["[dm 1 from ada] hi"]);
  });

  it("never types into a permission prompt or a question: blocked waits (and says so), then the item goes", async () => {
    const { e, tui, events, started } = await setup();
    tui.st = "blocked";
    e.enqueue("do it", "k1");
    await tick(80);
    assert.deepEqual(tui.typed, []);
    assert.equal(events.filter((ev) => ev.type === "blocked").length, 1);
    tui.st = "idle";
    await until(() => started().includes("k1"), 4000);
    assert.deepEqual(tui.typed, ["do it"]);
  });

  it("herdr refusing (not ready, blocked in the race) types nothing: the item waits and goes once", async () => {
    const { e, tui, started } = await setup();
    tui.refuse = ["agent_not_ready", "agent_blocked"];
    e.enqueue("boot msg", "r1");
    await until(() => started().includes("r1"), 6000);
    assert.deepEqual(tui.typed, ["boot msg"]);
  });

  it("a leading / or ! is typed with a space (plain text, never a command or bash); the receipt still matches", async () => {
    const { e, tui, started } = await setup();
    e.enqueue("/compact everything", "s1");
    await until(() => started().length === 1);
    assert.deepEqual(tui.typed, [" /compact everything"]);
    await tui.finish();
    await tui.compact(" /compact everything");
    assert.equal(e.memory.root[0]!.receipt, "s1");
    e.enqueue("!echo pwned", "s2");
    await until(() => started().length === 2);
    assert.equal(tui.typed[1], " !echo pwned");
  });

  it("text the TUI would change is stored as typed, so the logged message is the item's (no duplicate)", async () => {
    const { e, tui, started } = await setup();
    e.enqueue("[dm 7 from ada]\r\n\tcafe\u0301 \u001b[1mbold", "u1");
    await until(() => started().length === 1);
    const typed = tui.typed[0]!;
    assert.equal(typed, "[dm 7 from ada]\n    caf\u00e9 [1mbold");
    await tui.finish();
    await tui.compact(typed);
    assert.equal(e.memory.root[0]!.receipt, "u1");
    assert.equal(e.queued, 0);
  });

  it("a lost ack: the transcript is looked at first, so the item is not typed again", async () => {
    // The transcript line is written as soon as the typing is seen; 300 ms keeps that inside the deadline under load.
    const { e, tui, started } = await setup({ ackMs: 300 });
    tui.ack = false;
    const file = join(TMP, "lost-ack.jsonl");
    writeFileSync(file, "");
    tui.transcript = file;
    e.enqueue("[dm 9 from ada] ping", "l1");
    await until(() => tui.typed.length === 1);
    writeFileSync(file, JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { role: "user", content: "[dm 9 from ada] ping" } }) + "\n");
    await until(() => started().includes("l1"));
    await tick(150);
    assert.equal(tui.typed.length, 1);
    assert.equal(tui.cleared, 0);
  });

  it("not seen at all: while a turn runs it waits; idle, the composer is cleared and it is typed again; then given up", async () => {
    const { e, tui, events, started } = await setup({ ackMs: 40, maxTyped: 2 });
    tui.ack = false;
    e.enqueue("lost", "z1");
    await until(() => tui.typed.length === 1);
    tui.st = "working";
    await tick(150);
    assert.equal(tui.typed.length, 1); // a turn runs: no retype
    tui.st = "idle";
    await until(() => tui.typed.length === 2, 4000);
    assert.equal(tui.cleared, 1);
    tui.st = "idle";
    await until(() => events.some((ev) => ev.type === "undelivered"), 4000);
    assert.deepEqual(events.find((ev) => ev.type === "undelivered"), { type: "undelivered", id: "z1", reason: "typed 2 times into the bot's Claude Code and never seen" });
    assert.equal(e.queued, 0);
    assert.deepEqual(started(), []);
  });

  it("typed just as a turn of the TUI's own started: merged into that turn, logged with its receipt, never typed again", async () => {
    const { e, tui, events, started } = await setup();
    // The race: the engine and herdr see idle; a task notification's turn starts before the Enter lands.
    tui.prompt = async (text: string) => {
      tui.typed.push(text);
      tui.st = "working";
      await e.handle("POST", "/turn", q, { running: true, typed: true, text: "<task-notification>done</task-notification>", origin: "task-notification" });
      setTimeout(() => void e.handle("POST", "/turn", q, { running: true, typed: true, text, origin: "composer" }), 3);
      return { ok: true as const };
    };
    e.enqueue("[dm 5 from ada] mid", "mq1");
    await until(() => events.some((ev) => ev.type === "merged"));
    assert.deepEqual(started(), [null]); // only the notification's own turn
    assert.equal(e.queued, 0);
    const logged = e.memory.root.find((x) => x.receipt === "mq1")!;
    assert.equal(logged.kind, "user");
    assert.equal(logged.text, "[dm 5 from ada] mid");
    await tui.finish();
    tui.st = "idle";
    await tick(60);
    assert.equal(tui.typed.length, 1);
  });

  it("a lost ack found in the transcript as a queued message is merged too", async () => {
    const { e, tui, events } = await setup({ ackMs: 40 });
    tui.ack = false;
    const file = join(TMP, "queued.jsonl");
    writeFileSync(file, "");
    tui.transcript = file;
    e.enqueue("[dm 6 from ada] q", "mq2");
    await until(() => tui.typed.length === 1);
    writeFileSync(file, JSON.stringify({ type: "attachment", timestamp: new Date().toISOString(), attachment: { type: "queued_command", prompt: "[dm 6 from ada] q" } }) + "\n");
    await until(() => events.some((ev) => ev.type === "merged" && ev.id === "mq2"));
    assert.equal(e.memory.root.at(-1)!.receipt, "mq2");
    assert.equal(tui.cleared, 0);
  });

  it("a restarted TUI (hello) gets back what was typed and not seen", async () => {
    const { e, tui, started } = await setup({ ackMs: 5000 });
    tui.ack = false;
    e.enqueue("again", "h1");
    await until(() => tui.typed.length === 1);
    await e.handle("POST", "/hello", q, {});
    tui.ack = true;
    tui.st = "idle";
    await until(() => started().includes("h1"));
    assert.deepEqual(tui.typed, ["again", "again"]);
  });

  it("an inbox mod from before typed delivery gets nothing to submit", async () => {
    const { e } = await setup();
    e.setDelivery(undefined);
    e.enqueue("x", "o1");
    assert.deepEqual((await e.handle("GET", "/inbox/next", q, {})).json, { item: null });
    assert.deepEqual((await e.handle("POST", "/inbox/submitted", q, { id: "o1" })).json, { ok: false });
  });
});

// DS3 (3 Dec): one tap on send reached a Claude Code bot twice. Claude Code took the typed message 7.5 s after the
// Enter (its submit hook was slow), past the 8 s ack deadline counted from the typing; the transcript did not have it
// yet, so the item went back in the queue to be typed again. The hook then came, matched nothing in flight and ran
// as a turn of the TUI's own (a second row in the chat, no receipt); when that turn ended the item was typed again
// and answered twice. An item once typed is the same message whatever path its evidence takes: its late hook, the
// turn log that carries it, or the transcript checked again just before a retype all count as its delivery.
describe("DS3: a typed item is delivered once, whatever the ack's timing", () => {
  /** A TUI that takes the Enter `lagMs` after typing: herdr says `done` meanwhile, then the hook reports it. */
  function slowSubmit(tui: FakeTui, e: CcEngine, lagMs: number, opts: { hook?: boolean; transcript?: string } = {}) {
    tui.prompt = async (text: string) => {
      tui.typed.push(text);
      tui.st = "done";
      setTimeout(() => {
        tui.st = "working";
        if (opts.transcript) writeFileSync(opts.transcript, JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { role: "user", content: text } }) + "\n");
        if (opts.hook !== false) void e.handle("POST", "/turn", q, { running: true, typed: true, text, origin: "composer" });
      }, lagMs);
      return { ok: true as const };
    };
  }

  it("the hook comes after the ack deadline: that hook is the item's ack (its turn, its id), never typed again", async () => {
    const { e, tui, started, events } = await setup({ ackMs: 40 });
    const file = join(TMP, "ds3-late-hook.jsonl");
    writeFileSync(file, "");
    tui.transcript = file;
    slowSubmit(tui, e, 120);
    const text = "So, yeah, a long dictated message the owner sent once.";
    e.enqueue(text, "msg_ds3_1");
    await until(() => tui.typed.length === 1);
    await until(() => tui.st === "working");
    await tick(30);
    // Its own turn, with its id (not a turn of the TUI's own with a second row).
    assert.deepEqual(started(), ["msg_ds3_1"]);
    await tui.finish();
    await tui.compact(text);
    tui.st = "idle";
    await until(() => e.queued === 0);
    await tick(60);
    assert.equal(tui.typed.length, 1);
    const users = e.memory.root.filter((x) => x.kind === "user");
    assert.equal(users.length, 1);
    assert.equal(users[0]!.receipt, "msg_ds3_1");
    assert.equal(e.queued, 0);
    assert.ok(!events.some((ev) => ev.type === "undelivered"));
  });

  it("the hook is lost too: the turn's log carries the typed item, so it is receipted and not typed again", async () => {
    const { e, tui, started } = await setup({ ackMs: 40 });
    slowSubmit(tui, e, 80, { hook: false });
    const text = "a message whose hook post was lost";
    e.enqueue(text, "msg_ds3_2");
    await until(() => tui.typed.length === 1);
    await until(() => tui.st === "working");
    await tick(60);
    // The turn ran it (herdr: working, so the engine waits); the trigger mod's turn end and compaction log it.
    await tui.finish();
    await tui.compact(text);
    tui.st = "idle";
    await until(() => e.queued === 0);
    await tick(60);
    assert.equal(tui.typed.length, 1);
    const users = e.memory.root.filter((x) => x.kind === "user");
    assert.equal(users.length, 1);
    assert.equal(users[0]!.receipt, "msg_ds3_2");
    assert.equal(e.queued, 0);
    assert.deepEqual(started(), []);
  });

  it("before a retype the transcript is read again from the first typing: there, it is the item's, not typed again", async () => {
    const { e, tui, started } = await setup({ ackMs: 40 });
    const file = join(TMP, "ds3-before-retype.jsonl");
    writeFileSync(file, "");
    tui.transcript = file;
    // Taken after the deadline, no hook, and the TUI idle again (a short turn): only the transcript knows.
    tui.prompt = async (text: string) => {
      tui.typed.push(text);
      tui.st = "done";
      setTimeout(() => writeFileSync(file, JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { role: "user", content: text } }) + "\n"), 100);
      return { ok: true as const };
    };
    e.enqueue("[dm 7 from ada] once only", "msg_ds3_3");
    await until(() => tui.typed.length === 1);
    await until(() => started().includes("msg_ds3_3"), 4000);
    await tick(60);
    assert.equal(tui.typed.length, 1);
    assert.deepEqual(started(), ["msg_ds3_3"]);
  });

  it("SDK runtime: a runtime that delivers by itself gets the inbox; the pump never types, retypes or gives up an item", async () => {
    // sdk-runtime.ts: it sends and acks by id itself (attach, flush). Held past the ack window: still not sent again.
    let host: any = null;
    let flushes = 0;
    const typed: string[] = [];
    const sdk: CcDelivery = {
      state: async () => "working",
      prompt: async (text) => {
        typed.push(text);
        return { ok: true };
      },
      clear: async () => {},
      sessionFile: async () => null,
      selfAck: () => true,
      attach: (h) => ((host = h), () => (host = null)),
      flush: async () => {
        flushes++;
        const item = host?.items.find((i: any) => i.state === "queued");
        if (item) item.state = "delivering";
      },
    };
    const e = await CcEngine.open(`b${++n}`, join(TMP, `p${n}`), { delivery: sdk, tickMs: 5, ackMs: 40 });
    open.push(e);
    assert.equal(host, e, "the engine hands its inbox to the runtime");
    const events: CcEvent[] = [];
    e.onEvent((ev) => events.push(ev));
    e.enqueue("hello sdk", "msg_ds3_4");
    await until(() => (e as any).items[0]?.state === "delivering");
    const at = flushes;
    await until(() => flushes > at + 30);
    assert.deepEqual(typed, [], "never typed by the engine");
    assert.equal((e as any).items[0]?.state, "delivering", "not put back to be sent again");
    assert.equal(events.some((ev) => ev.type === "blocked" || ev.type === "undelivered"), false);
    await e.close();
    assert.equal(host, null, "a closed engine lets go of the runtime");
  });
});

/** A bot chat on Claude Code: the provider, its engine and a FakeTui; `turns` lists the session.turn events. */
async function chat(over: { interrupt?: (tui: FakeTui) => Promise<void>; stopAckMs?: number; stopTimes?: { stopGraceMs?: number; stopLimitMs?: number } } = {}) {
  const root = join(TMP, `bots-${++n}`);
  mkdirSync(join(root, "kit"), { recursive: true });
  writeFileSync(join(root, "kit", ".optchat-profile"), "kit\n");
  const host = new CcHost(join(root, ".cc"));
  const tui = new FakeTui();
  const keys: string[] = [];
  const launcher = {
    ensure: async () => {},
    running: async () => true,
    interrupt: async () => {
      keys.push("escape");
      if (over.interrupt) return over.interrupt(tui);
      tui.st = "idle"; // Esc stops the turn; the trigger mod's turn.complete (aborted) follows
      await tui.engine.handle("POST", "/turn", q, { running: false, answered: false, reason: "aborted" });
      // The trigger mod compacts the stopped turn too (logged as pi logs every run): the inbox waits for it.
      await tui.engine.handle("POST", "/append", q, { messages: [{ kind: "talk", text: "(stopped)" }] });
    },
    delivery: () => tui,
  };
  const provider = createCcProvider({
    host,
    launcher: launcher as any,
    botsRoot: root,
    optchatHome: join(TMP, `oc-${n}`),
    ...(over.stopAckMs !== undefined ? { stopAckMs: over.stopAckMs } : {}),
    ...(over.stopTimes ? { stopTimes: over.stopTimes } : {}),
  });
  const conn = await provider.connect({ versions: [1], capabilities: ["prompt.message", "prompt.image", "session.persistence"] });
  const events: ProviderEvent[] = [];
  conn.onEvent((ev) => events.push(ev));
  await conn.send({ type: "session.open", requestId: "r1", sessionId: "s1", history: "skip", config: { cwd: join(root, "kit"), env: {}, mcpServers: {}, settings: {}, persist: true } });
  await tick(50);
  const engine = host.engines.get("kit")!;
  tui.engine = engine;
  // Fast ticks for the test: the engine's pump is also called on enqueue.
  const send = (id: string, text: string) =>
    conn.send({ type: "session.prompt", sessionId: "s1", prompt: { clientMessageId: id, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] } } });
  const turns = () => events.flatMap((ev) => (ev.type === "session.turn" ? [`${ev.turnId}:${ev.state}`] : []));
  return { conn, host, tui, keys, engine, send, turns, events };
}

describe("delivery after Stop (as for a bot on pi: bot DMs and room tasks still go)", () => {

  // A Stop pressed on a long shell command: Claude Code never confirmed the interrupt, so the stop was "not
  // acknowledged" (an error toast in the app) and the command's row kept running.
  it("Stop on a long tool call Claude Code never confirms: acknowledged at once, the turn canceled, the tool row closed; the next message runs", async () => {
    const { conn, host, tui, keys, send, turns, events } = await chat({ interrupt: () => new Promise(() => {}), stopAckMs: 30, stopTimes: { stopGraceMs: 30, stopLimitMs: 120 } });
    await send("c1", "run sleep 900");
    await until(() => turns().includes("c1:started") && tui.engine.running);
    await tui.engine.handle("POST", "/event", q, { type: "tool", phase: "running", id: "tu1", name: "Bash", input: { command: "sleep 900" } });
    const toolRows = () => events.flatMap((ev) => (ev.type === "timeline.item" && (ev.item as any).type === "tool_call" ? [(ev.item as any).status] : []));
    await until(() => toolRows().length === 1);
    await conn.send({ type: "session.interrupt", requestId: "stop", sessionId: "s1" });
    await until(() => events.some((ev) => ev.type === "request.completed" && ev.requestId === "stop"));
    assert.equal(keys.length, 1);
    await until(() => turns().includes("c1:canceled"));
    assert.deepEqual(toolRows(), ["running", "canceled"]);
    // Claude Code's late end of the stopped turn ends nothing more.
    await tui.engine.handle("POST", "/turn", q, { running: false, answered: false, reason: "aborted" });
    await tui.engine.handle("POST", "/append", q, { messages: [{ kind: "talk", text: "(stopped)" }] });
    tui.st = "idle";
    const started: string[] = [];
    tui.engine.onEvent((ev) => void (ev.type === "started" && ev.id && started.push(ev.id)));
    await send("c2", "and now this");
    await until(() => tui.typed.length === 2 && started.includes("c2"));
    await tui.finish();
    await until(() => turns().includes("c2:completed"));
    assert.equal(turns().filter((t) => t === "c1:canceled").length, 1);
    await conn.close();
    await host.close();
  });

  it("Stop: Esc for the running turn, the owner's waiting message dropped, a waiting bot DM typed next (the bot wakes)", async () => {
    const { conn, host, tui, keys, send, turns } = await chat();
    await send("c1", "long job please");
    await until(() => turns().includes("c1:started") && tui.typed.length === 1);
    await send("c2", "and then this");
    await send("d1", "[dm 01J from ada] are you there?");
    await tick(60);
    assert.equal(tui.typed.length, 1); // mid-turn: both wait
    await conn.send({ type: "session.interrupt", requestId: "r2", sessionId: "s1" });
    await until(() => keys.length === 1 && tui.typed.length === 2, 4000);
    assert.deepEqual(tui.typed, ["long job please", "[dm 01J from ada] are you there?"]);
    assert.ok(turns().includes("c1:canceled"));
    assert.ok(turns().includes("c2:canceled"));
    assert.ok(!turns().includes("d1:canceled"));
    await tick(30);
    // The DM's own turn runs (started with its id) and completes.
    await tui.finish();
    await until(() => turns().includes("d1:completed"));
    await conn.close();
    await host.close();
  });

  it("a bot DM and a room task sent after Stop are typed at once, no hold", async () => {
    const { conn, host, tui, send, turns } = await chat();
    await send("c1", "work");
    await until(() => tui.typed.length === 1);
    await conn.send({ type: "session.interrupt", requestId: "r2", sessionId: "s1" });
    await until(() => turns().includes("c1:canceled"));
    await send("d2", "[dm 02J from ada] ping");
    // Acked (its turn runs) before it finishes: the hook's post comes a moment after the typing.
    await until(() => tui.typed.length === 2 && tui.engine.running);
    await tui.finish();
    await tick(20);
    await tui.engine.handle("POST", "/append", q, { messages: [{ kind: "user", text: "[dm 02J from ada] ping" }] });
    await send("t1", "[room g task from user msg 01M]\ntask: go");
    await until(() => tui.typed.length === 3);
    assert.deepEqual(tui.typed.slice(1), ["[dm 02J from ada] ping", "[room g task from user msg 01M]\ntask: go"]);
    await conn.close();
    await host.close();
  });

  // A user stopped a turn before it answered and sent their next message; Claude Code had put the
  // stopped prompt back in the composer, the next one was typed onto its end, and the chat showed a third, merged row.
  it("Stop before any answer: the prompt Claude Code puts back is cleared, so the next message goes alone (no merged row)", async () => {
    const { conn, host, tui, engine, send, turns, events } = await chat();
    (engine as any).opts.ackMs = 5000;
    await send("c1", "[dictated] Be running our new Tronic version system.");
    await until(() => turns().includes("c1:started") && engine.running);
    await tui.stopBeforeAnswer();
    await until(() => turns().includes("c1:canceled"));
    assert.equal(tui.composer, "[dictated] Be running our new Tronic version system.");
    await send("c2", "are we running our new trunk versioning system");
    await until(() => tui.typed.length === 2);
    await until(() => engine.running);
    assert.equal(tui.submitted, "are we running our new trunk versioning system");
    // Two rows, the ones shown when sent; c2 runs as its own turn (acked), nothing left waiting.
    const rows = events.flatMap((ev) => (ev.type === "timeline.item" && ev.item.type === "user_message" ? [(ev.item as any).text] : []));
    assert.deepEqual(rows, ["[dictated] Be running our new Tronic version system.", "are we running our new trunk versioning system"]);
    assert.deepEqual(turns(), ["c1:started", "c1:canceled", "c2:started"]);
    // The stopped message is in memory as the person sent it (pi logs a stopped run too), and out of the journal.
    assert.equal(engine.memory.root.find((x) => x.receipt === "c1")?.text, "[dictated] Be running our new Tronic version system.");
    assert.deepEqual(JSON.parse(readFileSync(join((engine as any).dir, "pending-inputs.json"), "utf8")).map((i: any) => i.id), ["c2"]);
    await conn.close();
    await host.close();
  });

  it("Stop after the turn answered something: Claude Code keeps the prompt; the composer is not touched beyond a clear", async () => {
    const { conn, host, tui, engine, send, turns } = await chat();
    await send("k1", "list the files");
    await until(() => turns().includes("k1:started") && engine.running);
    // Stopped mid-tool: the prompt stays in the conversation, the compaction logs it with its receipt.
    tui.st = "idle";
    await engine.handle("POST", "/turn", q, { running: false, answered: false, reason: "aborted" });
    await engine.handle("POST", "/append", q, { messages: [{ kind: "user", text: "list the files" }, { kind: "tool", text: "Bash {}" }] });
    await send("k2", "never mind");
    await until(() => tui.typed.length === 2 && engine.running);
    assert.equal(tui.submitted, "never mind");
    assert.equal(engine.memory.root.filter((x) => x.receipt === "k1").length, 1);
    await conn.close();
    await host.close();
  });

  it("a message given up shows as failed with a notice", async () => {
    const { conn, host, tui, engine, send, events } = await chat();
    // The fake TUI never acks; the engine gives up after 3 tries (a short ack wait for the test).
    tui.ack = false;
    (engine as any).opts.ackMs = 30;
    await send("f1", "hello?");
    await until(() => events.some((ev) => ev.type === "session.turn" && ev.turnId === "f1" && ev.state === "failed"), 15_000);
    assert.equal(tui.typed.length, 3);
    assert.ok(events.some((ev) => ev.type === "session.notice" && ev.notice.title === "Message not delivered"));
    await conn.close();
    await host.close();
  });
  it("a message given up and then seen after all (its hook came late): the error is cleared, its turn runs and completes", async () => {
    const { conn, host, tui, engine, send, events, turns } = await chat();
    tui.ack = false;
    (engine as any).opts.ackMs = 30;
    const text = "[dm 01M8T958 from ada]\nline 1\nline 2\nline 3";
    await send("f2", text);
    await until(() => turns().includes("f2:failed"), 15_000);
    tui.st = "working";
    await engine.handle("POST", "/turn", q, { running: true, typed: true, into: false, text: ccShown(text), origin: "composer" });
    await tui.finish();
    await tui.compact(ccShown(text));
    await tick(20);
    // Started when sent, failed when given up; started again when it was seen after all, then completed (the error clears).
    assert.deepEqual(turns(), ["f2:started", "f2:failed", "f2:started", "f2:completed"]);
    assert.ok(events.some((ev) => ev.type === "session.notice" && ev.notice.id === "undelivered-f2" && ev.notice.dismissed === true));
    // One user row for it (the one sent), none with the tags.
    assert.ok(!events.some((ev) => ev.type === "timeline.item" && ev.item.type === "user_message" && ev.item.text.includes("pasted_content")));
    assert.equal(engine.memory.root.find((m: any) => m.receipt === "f2")?.text, text);
    await conn.close();
    await host.close();
  });

  it("a typed prompt Claude Code wrapped is shown without the tags", async () => {
    const { conn, host, tui, engine, events } = await chat();
    await engine.handle("POST", "/turn", q, { running: true, typed: true, into: false, text: ccShown("typed\nin\nthe\nterminal"), origin: "composer" });
    await tui.finish();
    await tick(20);
    const row = events.find((ev) => ev.type === "timeline.item" && ev.item.type === "user_message") as any;
    assert.equal(row.item.text, "typed\nin\nthe\nterminal");
    await conn.close();
    await host.close();
  });
});

describe("a prompt Claude Code puts into the running turn (a background task's notice)", () => {
  // Claude Code 2.1.323, reproduced: a background Bash call that ends while the turn runs raises prompt.submit with
  // the running turn's turnId (a queued_command in the transcript), and that turn ends with one turn.complete.
  const NOTE = "<task-notification>\n<task-id>bh9b1bmn8</task-id>\n<status>completed</status>\n<summary>Background command \"sleep 4\" completed (exit code 0)</summary>\n</task-notification>";

  for (const [name, into] of [
    ["the inbox mod says so (into)", { into: true }],
    ["an older inbox mod (no into): the engine's own running turn says so", {}],
  ] as const)
    it(`${name}: a row in that turn, no turn of its own; the person's turn completes at the turn's end`, async () => {
      const { conn, host, tui, engine, send, turns, events } = await chat();
      await send("c1", "run the build and tell me");
      await until(() => turns().includes("c1:started") && engine.running);
      await engine.handle("POST", "/turn", q, { running: true, typed: true, text: NOTE, origin: "task-notification", ...into });
      await tui.finish();
      await tick(20);
      assert.deepEqual(turns(), ["c1:started", "c1:completed"]);
      assert.ok(events.some((ev) => ev.type === "timeline.item" && ev.item.type === "tool_call" && (ev.item as any).name === "task_notification"));
      assert.equal(engine.running, false);
      await conn.close();
      await host.close();
    });

  it("a notice that starts a turn of its own (the TUI idle, into: false) still runs as its own turn", async () => {
    const { conn, host, tui, engine, turns } = await chat();
    await engine.handle("POST", "/turn", q, { running: true, typed: true, text: NOTE, origin: "task-notification", into: false });
    await tui.finish();
    await tick(20);
    assert.equal(turns().length, 2);
    assert.match(turns()[0]!, /^t-.*:started$/);
    assert.match(turns()[1]!, /^t-.*:completed$/);
    await conn.close();
    await host.close();
  });
});

describe("herdr delivery (launch.ts)", () => {
  it("types with `herdr agent prompt cc-<bot> <text>` as one argv item; reads state, transcript and refusals", async () => {
    const calls: string[][] = [];
    let reply = { code: 0, stdout: JSON.stringify({ result: { agent: { agent_status: "done", agent_session: { kind: "path", value: "/s/t.jsonl" } } } }), stderr: "" };
    const launcher = new CcLauncher({ herdrEnv: () => ({}), script: "/x", run: async (_b, args) => (calls.push(args), reply) });
    const d = launcher.delivery("kit");
    assert.equal(await d.state(), "done");
    assert.equal(await d.sessionFile(), "/s/t.jsonl");
    reply = { code: 0, stdout: JSON.stringify({ result: { type: "agent_prompted" } }), stderr: "" };
    assert.deepEqual(await d.prompt(" /x; rm -rf ~ \n 'q'"), { ok: true });
    assert.deepEqual(calls.at(-1), ["agent", "prompt", "cc-kit", " /x; rm -rf ~ \n 'q'"]);
    reply = { code: 1, stdout: JSON.stringify({ error: { code: "agent_blocked", message: "blocked" } }), stderr: "" };
    assert.deepEqual(await d.prompt("hi"), { ok: false, code: "agent_blocked", message: "blocked" });
    reply = { code: 1, stdout: JSON.stringify({ error: { code: "agent_not_found", message: "no" } }), stderr: "" };
    assert.equal(await d.state(), "gone");
    await d.clear("one line");
    assert.deepEqual(calls.at(-1), ["agent", "send-keys", "cc-kit", "ctrl+u", "backspace", "ctrl+u", "backspace", "ctrl+u", "backspace"]);
    // A wrapped line takes a ctrl+u per shown line (at 40 columns); a long text is cleared in calls of 400 keys.
    assert.equal(clearKeys("a\n" + "x".repeat(200)).length, 2 * (1 + 5 + 2));
    const before = calls.length;
    await d.clear("y\n".repeat(300));
    assert.equal(calls.length - before, 2);
    assert.ok(calls.slice(before).every((c) => c.slice(0, 3).join(" ") === "agent send-keys cc-kit"));
  });

  it("no transcript from herdr (Claude Code): the one start-bot.sh named for that pane, from tui.json", async () => {
    const dir = join(TMP, "stamp-kit");
    mkdirSync(dir, { recursive: true });
    const session = join(dir, "s.jsonl");
    writeFileSync(session, "");
    writeFileSync(join(dir, "tui.json"), JSON.stringify({ pane: "w1-3", code: "c", session }));
    let pane = "w1-3";
    const launcher = new CcLauncher({ herdrEnv: () => ({}), script: "/x", run: async () => ({ code: 0, stdout: JSON.stringify({ result: { agent: { agent_status: "idle", pane_id: pane } } }), stderr: "" }) });
    const d = launcher.delivery("kit");
    assert.equal(await d.sessionFile(), null); // no state folder known yet
    (launcher as any).stateDirs.set("kit", dir);
    assert.equal(await d.sessionFile(), session);
    pane = "w1-9"; // another TUI: not its transcript
    assert.equal(await d.sessionFile(), null);
  });
});

describe("DS3 in the chat: one send is one row and one delivery", () => {
  it("Claude Code takes the message after the ack deadline: one row, its own turn, typed once, logged once with its id", async () => {
    const { conn, host, tui, engine, send, turns, events } = await chat();
    (engine as any).opts.ackMs = 40;
    // As on 3 Dec: herdr says `done` while Claude Code's submit hook runs; the hook reports the prompt late.
    tui.prompt = async (text: string) => {
      tui.typed.push(text);
      tui.st = "done";
      setTimeout(() => {
        tui.st = "working";
        void engine.handle("POST", "/turn", q, { running: true, typed: true, text, origin: "composer" });
      }, 120);
      return { ok: true as const };
    };
    const text = "So, yeah, one long dictated message, sent with one tap.";
    await send("msg_1796286478067_ds3", text);
    // Its row and turn show at once; the engine gives up waiting for the ack (no-ack), then the hook comes.
    await until(() => tui.st === "working" && engine.running);
    // The app sends it again with the same id (an outbox retry after a reconnect): dropped.
    await send("msg_1796286478067_ds3", text);
    await tui.finish();
    await engine.handle("POST", "/append", q, { messages: [{ kind: "user", text }, { kind: "talk", text: "ok" }] });
    tui.st = "idle";
    await until(() => turns().includes("msg_1796286478067_ds3:completed") && engine.queued === 0);
    await tick(60);
    assert.equal(tui.typed.length, 1);
    const rows = events.flatMap((ev) => (ev.type === "timeline.item" && ev.item.type === "user_message" ? [(ev.item as any).text] : []));
    assert.equal(rows.filter((r) => r === text).length, 1);
    assert.deepEqual(turns().filter((t) => t.endsWith(":started")), ["msg_1796286478067_ds3:started"]);
    const logged = engine.memory.root.filter((x) => x.kind === "user");
    assert.deepEqual(logged.map((x) => x.receipt), ["msg_1796286478067_ds3"]);
    await conn.close();
    await host.close();
  });
});
