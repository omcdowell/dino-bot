/**
 * The conformance suite of the engine contract (server/engine/contract.ts).
 *
 * Each behaviour is written from outside: a message goes in through EngineSession, the test plays the model through a
 * Puppet, and only EngineSession's results and events are checked. One suite, every engine: a scripted fake engine,
 * today's Claude Code engine (the real CcEngine) over a fake TUI, and the same over the real SDK runtime with a fake
 * Claude Agent SDK, both through server/engine/cc.ts. A new engine brings a bench (a session and a puppet).
 */
import { strict as assert } from "node:assert";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { CcHost, type CcEngine, type CcEvent } from "../server/cc/engine";
import type { CcDelivery } from "../server/cc/deliver";
import { SdkRuntime } from "../server/cc/sdk-runtime";
import type { SdkOptions, SdkUserMessage } from "../server/cc/sdk-types";
import { CC_SDK_CAPS, CC_TUI_CAPS, ccSession } from "../server/engine/cc";
import { acpBench, FakeAgent, TEST_TIMEOUTS } from "./acp-fake-agent";
import { AgyHost } from "../server/agy/engine";
import { CodexHost } from "../server/codex/engine";
import { createCodexSession } from "../server/codex/session";
import { FakeCodexServer } from "./codex-fake-server";
import { piBench } from "./pi-bench";
import { acpSession } from "../server/engine/acp/session";
import {
  blockers,
  capsMismatch,
  EngineError,
  NO_CAPS,
  type EngineAccepted,
  type EngineCaps,
  type EngineEvent,
  type EngineMessage,
  type EngineSession,
} from "../server/engine/contract";

const TMP = join(import.meta.dirname, "..", ".test-tmp-ec")  // short: profile sockets under it must stay under the 107-byte unix socket limit, even in a deep checkout;
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const cleanup: Array<() => Promise<unknown>> = [];
after(async () => {
  for (const c of cleanup.reverse()) await c().catch(() => {});
  rmSync(TMP, { recursive: true, force: true });
});

async function until(ok: () => boolean, what: string, ms = 5000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 2));
  }
}

/** The model's side of an engine under test. */
interface Puppet {
  /** The messages the model's side has been given, as it got them. */
  received(): string[];
  /** Streams an answer in the running turn: each part is the answer so far; the last is the whole. */
  say(parts: string[]): Promise<void>;
  /** Thinks in the running turn (one block): each part is the thought so far. */
  think(parts: string[]): Promise<void>;
  /** A tool call in the running turn: it runs, then it is done. */
  tool(id: string, name: string, result: { output: string; isError?: boolean }): Promise<void>;
  /** The running turn ends with its answer. */
  finish(): Promise<void>;
  /** The engine starts a turn by itself (a background task's notice). */
  notice(text: string): Promise<void>;
  /** From now on the engine never takes a message. Absent: the engine keeps every message until it takes it. */
  deaf?(): void;
  /** caps.permissions "ask": the model calls a tool that needs the owner's answer; resolves with that answer. */
  ask?(tool: string, input: Record<string, unknown>): Promise<{ allow: boolean }>;
  /** caps.permissions "own-ui": the engine's own interface waits on the owner (a permission prompt in its terminal). */
  block?(): void;
  unblock?(): void;
  /** caps.images "block": the image blocks the model's side has been given, in order. */
  images?(): Array<{ data: string; mimeType?: string }>;
}
interface Bench {
  session: EngineSession;
  puppet: Puppet;
  /** A new session on the same engine (the old one closed), as after a restart of the host. */
  reopen?(): Promise<EngineSession>;
  /** Why the bench has no `deaf` (C5 is skipped, with this reason). */
  noDeaf?: string;
  /**
   * The host (the daemon) restarts: the old session and the engine's host side go, a new host opens the same engine
   * state, and the engine's own process lives on or not as caps.survivesRestart says. -> the new session.
   */
  restart?(): Promise<EngineSession>;
}

const msg = (id: string, text: string): EngineMessage => ({ id, parts: [{ type: "text", text }] });
const record = (session: EngineSession) => {
  const events: EngineEvent[] = [];
  session.on((e) => events.push(e));
  return events;
};
const kinds = (events: EngineEvent[]) => events.filter((e) => e.type.startsWith("turn.") || e.type === "text").map((e) => e.type);
const ends = (events: EngineEvent[]) => events.filter((e) => e.type === "turn.end").length;
const turnOf = (e: EngineEvent): string | null | undefined => ("turn" in e ? e.turn : undefined);

/**
 * Contract rule 1, checked on a whole recording: starts and ends pair up, no start before the open turn's end, and
 * every event that names a turn comes between that turn's start and end.
 */
function bracketed(events: EngineEvent[]) {
  let open: string | null = null;
  const seen = new Set<string>();
  for (const e of events) {
    if (e.type === "turn.start") {
      assert.equal(open, null, `turn ${e.turn} started before ${open} ended`);
      assert.ok(!seen.has(e.turn), `turn id ${e.turn} used twice`);
      seen.add(e.turn);
      open = e.turn;
    } else if (e.type === "turn.end") {
      assert.equal(e.turn, open, "an end names the open turn");
      open = null;
    } else {
      const t = turnOf(e);
      if (typeof t === "string") assert.equal(t, open, `${e.type} of turn ${t} outside its turn`);
    }
  }
  return seen;
}

/** The behaviours every engine keeps. */
function conformance(name: string, make: () => Promise<Bench>) {
  describe(`engine contract: ${name}`, () => {
    it("C1 a message is acked by its id; its turn starts once and ends once", async () => {
      const { session, puppet } = await make();
      const events = record(session);
      const got = await session.send(msg("m1", "hello"));
      assert.equal(got.accepted, "turn");
      assert.equal(puppet.received().length, 1);
      await puppet.say(["hi"]);
      await puppet.finish();
      await until(() => ends(events) === 1, "the turn's end");
      const start = events.filter((e) => e.type === "turn.start");
      const end = events.filter((e) => e.type === "turn.end");
      assert.equal(start.length, 1);
      assert.equal(end.length, 1);
      assert.equal(start[0]!.type === "turn.start" && start[0]!.message, "m1", "the turn names the message that started it");
      assert.equal(start[0]!.turn, got.turn);
      assert.equal(end[0]!.type === "turn.end" && end[0]!.reason, "done");
      assert.deepEqual(kinds(events), ["turn.start", "text", "text", "turn.end"]);
      bracketed(events);
    });

    it("C2 an answer streams as its whole text so far; the last event is final; every event carries the turn", async () => {
      const { session, puppet } = await make();
      const events = record(session);
      const { turn } = await session.send(msg("m1", "count"));
      await puppet.say(["one", "one two", "one two three"]);
      await puppet.finish();
      await until(() => ends(events) === 1, "the turn's end");
      const text = events.flatMap((e) => (e.type === "text" ? [e] : []));
      assert.deepEqual(
        text.map((e) => e.text),
        ["one", "one two", "one two three", "one two three"],
      );
      assert.deepEqual(
        text.map((e) => e.final),
        [false, false, false, true],
      );
      assert.equal(new Set(text.map((e) => e.block)).size, 1, "one block for one answer");
      for (const e of events) if ("turn" in e && e.type !== "usage" && e.type !== "permission") assert.equal(e.turn, turn);
      bracketed(events);
    });

    it("C3 a stop ends the running turn as stopped, never as an error; a stop while idle does nothing", async () => {
      const { session, puppet } = await make();
      const events = record(session);
      await session.interrupt();
      assert.equal(events.length, 0, "idle: nothing happens");
      await session.send(msg("m1", "long job"));
      await puppet.say(["working"]);
      await session.interrupt();
      const end = events.filter((e) => e.type === "turn.end");
      assert.equal(end.length, 1, "interrupt resolves after the turn's end is out");
      assert.equal(end[0]!.type === "turn.end" && end[0]!.reason, "stopped");
      assert.equal(end[0]!.type === "turn.end" && end[0]!.error, undefined);
      bracketed(events);
    });

    it("C4 the same message id twice is delivered once, also from a new session of the same engine", async () => {
      const bench = await make();
      const { session, puppet } = bench;
      const events = record(session);
      const [a, b] = await Promise.all([session.send(msg("m1", "once")), session.send(msg("m1", "once"))]);
      assert.deepEqual(a, b);
      await puppet.finish();
      await until(() => ends(events) === 1, "the turn's end");
      assert.equal(puppet.received().length, 1);
      assert.equal(events.filter((e) => e.type === "turn.start").length, 1);
      if (!bench.reopen) return;
      const again = await bench.reopen();
      const later = record(again);
      assert.deepEqual(await again.send(msg("m1", "once")), { accepted: "before", turn: null });
      assert.equal(puppet.received().length, 1, "never given to the model again");
      assert.equal(later.filter((e) => e.type === "turn.start").length, 0);
    });

    it("C5 a message the engine never takes is refused as undelivered, and no turn starts", async (t) => {
      const { session, puppet, noDeaf } = await make();
      if (!puppet.deaf) return t.skip(noDeaf ?? "the bench has no deaf engine");
      const events = record(session);
      puppet.deaf();
      await assert.rejects(session.send(msg("m1", "anyone?")), (e: unknown) => e instanceof EngineError && e.kind === "undelivered");
      assert.equal(events.filter((e) => e.type === "turn.start").length, 0);
    });

    it("C6 a message sent while a turn runs joins it or runs next, as caps.steer says; given to the model once", async () => {
      const { session, puppet } = await make();
      const events = record(session);
      const first = await session.send(msg("m1", "first"));
      assert.equal(first.accepted, "turn");
      const second = session.send(msg("m2", "second"));
      let got: EngineAccepted;
      if (session.caps.steer === "into-turn") {
        got = await second;
        assert.deepEqual(got, { accepted: "into-turn", turn: first.turn });
        const input = events.filter((e) => e.type === "turn.input");
        assert.equal(input.length, 1);
        assert.equal(input[0]!.type === "turn.input" && input[0]!.message, "m2");
        await puppet.say(["both"]);
        await puppet.finish();
      } else {
        await puppet.say(["one"]);
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(puppet.received().length, 1, "waits while the turn runs");
        await puppet.finish();
        got = await second;
        assert.equal(got.accepted, "turn");
        assert.notEqual(got.turn, first.turn);
        await puppet.say(["two"]);
        await puppet.finish();
      }
      await until(() => ends(events) === (session.caps.steer === "into-turn" ? 1 : 2), "the turns' ends");
      assert.deepEqual(puppet.received(), ["first", "second"]);
      const named = events.flatMap((e) => (e.type === "turn.start" || e.type === "turn.input" ? [e.message] : []));
      assert.deepEqual(named, ["m1", "m2"], "each message acked once");
      bracketed(events);
    });

    it("C7 two chats, one engine: each turn and its events carry the id of the message that started it", async () => {
      const bench = await make();
      const { session, puppet } = bench;
      const events = record(session);
      // Chat A sends a; chat B sends b while a's turn runs. Routing each event by its turn id must reach the right chat.
      const a = await session.send(msg("a", "from chat A"));
      const pb = session.send(msg("b", "from chat B"));
      if (session.caps.steer === "into-turn") await pb;
      await puppet.say(["answer for A"]);
      await puppet.finish();
      if (session.caps.steer === "next-turn") {
        await pb;
        await puppet.say(["answer for B"]);
        await puppet.finish();
      }
      const b = await pb;
      await until(() => ends(events) === (session.caps.steer === "into-turn" ? 1 : 2), "the turns' ends");
      const chats = new Map<string, string[]>();
      for (const e of events) if ((e.type === "turn.start" || e.type === "turn.input") && e.message) chats.set(e.turn, [...(chats.get(e.turn) ?? []), e.message]);
      assert.ok(a.turn && chats.get(a.turn)?.includes("a"), "a's turn names a");
      assert.ok(b.turn && chats.get(b.turn)?.includes("b"), "b's turn names b");
      const answers = events.flatMap((e) => (e.type === "text" && e.final ? [[e.turn, e.text]] : []));
      if (session.caps.steer === "next-turn")
        assert.deepEqual(answers, [
          [a.turn, "answer for A"],
          [b.turn, "answer for B"],
        ]);
      else assert.deepEqual(answers, [[a.turn, "answer for A"]]);
      bracketed(events);
      // Turn ids are unique across sessions too (contract rule 5): a new session's turns never reuse one.
      if (bench.reopen) {
        const again = await bench.reopen();
        const later = record(again);
        const c = await again.send(msg("c", "from chat C"));
        assert.ok(c.turn && !chats.has(c.turn), "a new session's turn id is new");
        await puppet.finish();
        await until(() => ends(later) === 1, "the new session's turn end");
      }
    });

    it("C8 2,000 characters with five newlines and angle brackets reach the model unchanged", async () => {
      const { session, puppet } = await make();
      const events = record(session);
      const line = "Paste <b>this</b> & <tag attr=\"x\">keep</tag> as it is; ";
      let text = "";
      for (let k = 0; k < 6; k++) text += (k ? "\n" : "") + line.repeat(10).slice(0, 2000 / 6 - (k ? 1 : 0));
      text = text.padEnd(2000, "x");
      assert.equal(text.length, 2000);
      assert.equal(text.split("\n").length, 6);
      await session.send(msg("long", text));
      assert.equal(puppet.received().at(-1), text);
      const start = events.find((e) => e.type === "turn.start");
      if (start?.type === "turn.start" && start.text !== undefined) assert.equal(start.text, text);
      await puppet.finish();
      await until(() => ends(events) === 1, "the turn's end");
    });

    it("C9 a turn the engine starts by itself names no message and has its own start and end", async () => {
      const { session, puppet } = await make();
      const events = record(session);
      await puppet.notice("a background task finished");
      await until(() => events.some((e) => e.type === "turn.start"), "the engine's own turn");
      const start = events.find((e) => e.type === "turn.start")!;
      assert.equal(start.type === "turn.start" && start.message, null);
      await puppet.say(["noted"]);
      await puppet.finish();
      await until(() => ends(events) === 1, "its end");
      assert.equal(events.filter((e) => e.type === "turn.start").length, 1);
      bracketed(events);
      // The next message gets a turn of its own.
      const next = await session.send(msg("m1", "and now"));
      assert.equal(next.accepted, "turn");
      assert.notEqual(next.turn, start.turn);
      await puppet.finish();
      await until(() => ends(events) === 2, "the message's turn end");
    });

    it("C10 a tool call is reported running, then done, under one id, with its error flag", async () => {
      const { session, puppet } = await make();
      const events = record(session);
      const { turn } = await session.send(msg("m1", "look"));
      await puppet.tool("t1", "Bash", { output: "ok" });
      await puppet.tool("t2", "Read", { output: "no such file", isError: true });
      await puppet.finish();
      await until(() => ends(events) === 1, "the turn's end");
      const tools = events.flatMap((e) => (e.type === "tool" ? [e] : []));
      assert.deepEqual(
        tools.map((e) => [e.id, e.phase]),
        [
          ["t1", "running"],
          ["t1", "done"],
          ["t2", "running"],
          ["t2", "done"],
        ],
      );
      for (const e of tools) assert.equal(e.turn, turn);
      const done = tools.filter((e) => e.phase === "done");
      assert.deepEqual(
        done.map((e) => [e.name, e.output, e.isError === true]),
        [
          ["Bash", "ok", false],
          ["Read", "no such file", true],
        ],
      );
      bracketed(events);
    });

    it("C11 thinking is reported only when caps.thinking; whole text so far; its last event is final", async () => {
      const { session, puppet } = await make();
      const events = record(session);
      const { turn } = await session.send(msg("m1", "think"));
      await puppet.think(["Let me", "Let me see"]);
      await puppet.say(["done thinking"]);
      await puppet.finish();
      await until(() => ends(events) === 1, "the turn's end");
      const thinking = events.flatMap((e) => (e.type === "thinking" ? [e] : []));
      if (!session.caps.thinking) return assert.equal(thinking.length, 0);
      assert.ok(thinking.length >= 2);
      assert.equal(new Set(thinking.map((e) => e.block)).size, 1);
      for (const e of thinking) assert.equal(e.turn, turn);
      assert.deepEqual(
        thinking.slice(0, 2).map((e) => e.text),
        ["Let me", "Let me see"],
      );
      assert.equal(thinking.at(-1)!.text, "Let me see");
      assert.equal(thinking.at(-1)!.final, true);
      assert.ok(thinking.slice(0, -1).every((e) => !e.final));
      bracketed(events);
    });

    it("C12 permissions: `ask` waits for the answer and resumes; `own-ui` reports blocked and holds messages", async () => {
      const { session, puppet } = await make();
      const events = record(session);
      if (session.caps.permissions === "ask") {
        assert.ok(puppet.ask && session.permission);
        const { turn } = await session.send(msg("m1", "write it"));
        const answer = puppet.ask("Write", { file_path: "notes.md" });
        await until(() => events.some((e) => e.type === "permission"), "the permission event");
        const p = events.find((e) => e.type === "permission")!;
        assert.ok(p.type === "permission");
        assert.equal(p.turn, turn);
        assert.equal(p.tool, "Write");
        assert.deepEqual(p.input, { file_path: "notes.md" });
        let answered = false;
        void answer.then(() => (answered = true));
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(answered, false, "the tool call waits");
        await session.permission(p.id, { allow: true });
        assert.deepEqual(await answer, { allow: true });
        await until(() => events.some((e) => e.type === "permission.done" && e.id === p.id), "permission.done");
        await assert.rejects(session.permission(p.id, { allow: true }), (e: unknown) => e instanceof EngineError, "answered once");
        await puppet.say(["written"]);
        await puppet.finish();
        await until(() => ends(events) === 1, "the turn's end");
        bracketed(events);
      } else if (session.caps.permissions === "own-ui") {
        assert.ok(puppet.block && puppet.unblock);
        assert.equal(session.permission, undefined);
        puppet.block();
        const sent = session.send(msg("m1", "while blocked"));
        await until(() => events.some((e) => e.type === "session" && e.state === "blocked"), "session blocked");
        assert.equal(puppet.received().length, 0, "nothing is given while the engine's own interface waits");
        puppet.unblock();
        assert.equal((await sent).accepted, "turn");
        await puppet.finish();
        await until(() => ends(events) === 1, "the turn's end");
      } else {
        assert.equal(session.permission, undefined);
        assert.equal(puppet.ask, undefined);
      }
    });

    it("C15 an image reaches the model as caps.images says: as a block, or refused and sent as a file path", async () => {
      const { session, puppet } = await make();
      const events = record(session);
      const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
      const image: EngineMessage = { id: "img", parts: [{ type: "text", text: "what is in it?" }, { type: "image", data: png, mimeType: "image/png" }] };
      if (session.caps.images === "block") {
        assert.ok(puppet.images, "a bench of an engine that takes image blocks shows them");
        assert.equal((await session.send(image)).accepted, "turn");
        assert.deepEqual(puppet.images(), [{ data: png, mimeType: "image/png" }]);
        assert.match(puppet.received().at(-1) ?? "", /what is in it\?/);
      } else {
        // Not as a block: refused before anything is given, so the memory side sends it as a file instead.
        await assert.rejects(session.send(image), (e: unknown) => e instanceof EngineError && e.kind === "protocol");
        assert.equal(puppet.received().length, 0);
        assert.equal(events.filter((e) => e.type === "turn.start").length, 0);
        if (session.caps.images === "none") return;
        const file: EngineMessage = { id: "file", parts: [{ type: "text", text: "what is in it?" }, { type: "file", path: "uploads/shot-1.png" }] };
        assert.equal((await session.send(file)).accepted, "turn");
        const got = puppet.received().at(-1) ?? "";
        assert.match(got, /what is in it\?/);
        assert.ok(got.includes("uploads/shot-1.png"), `the model is given the file's path: ${got}`);
      }
      await puppet.finish();
      await until(() => ends(events) === 1, "the turn's end");
      bracketed(events);
    });

    it("C19 a host restart: a running turn lives on or ends as caps.survivesRestart says; no message is lost or given twice", async (t) => {
      const bench = await make();
      if (!bench.restart) return t.skip("the bench cannot restart its host");
      const { session, puppet } = bench;
      const events = record(session);
      await session.send(msg("r1", "done before"));
      await puppet.finish();
      await until(() => ends(events) === 1, "the first turn's end");
      // A turn runs when the host goes; a third message joins it or waits for the next turn.
      const during = await session.send(msg("r2", "running at the restart"));
      assert.equal(during.accepted, "turn");
      await puppet.say(["half an answer"]);
      const third = session.send(msg("r3", "sent before the restart")).catch(() => null);
      if (session.caps.steer === "into-turn") assert.equal((await third)?.accepted, "into-turn");
      const again = await bench.restart();
      const later = record(again);
      // The memory side sends again what it has not seen answered: each goes at most once more.
      const r3 = again.send(msg("r3", "sent before the restart"));
      if (session.caps.survivesRestart) {
        // The engine's turn went on through the restart: it ends there, and the new host logs it.
        await puppet.finish();
      }
      assert.deepEqual(await again.send(msg("r2", "running at the restart")), { accepted: "before", turn: null }, "the running turn's message is never given again");
      assert.deepEqual(await again.send(msg("r1", "done before")), { accepted: "before", turn: null });
      const got3 = await r3;
      if (session.caps.steer === "into-turn") assert.deepEqual(got3, { accepted: "before", turn: null }, "it was in the turn: never again");
      else {
        assert.equal(got3.accepted, "turn", "kept through the restart and given once");
        await puppet.finish();
        await until(() => ends(later) === 1, "the third's turn end");
      }
      const after = await again.send(msg("r4", "after the restart"));
      assert.equal(after.accepted, "turn");
      await puppet.finish();
      await until(() => later.filter((e) => e.type === "turn.end").length === later.filter((e) => e.type === "turn.start").length, "the new turns' ends");
      const count = (text: string) => puppet.received().filter((r) => r === text).length;
      for (const text of ["done before", "running at the restart", "sent before the restart", "after the restart"]) assert.equal(count(text), 1, `"${text}" given once`);
      bracketed(later);
    });

    it("C25 idle-stop: park keeps a running turn; once idle it stops the engine with no event; the next message runs as a turn", async (t) => {
      const { session, puppet } = await make();
      if (!session.park) return t.skip("the engine is never stopped for idleness");
      const events = record(session);
      await session.send(msg("p1", "before the stop"));
      assert.equal(await session.park(), false, "a turn runs: kept");
      await puppet.finish();
      await until(() => ends(events) === 1, "the first turn's end");
      // Idle as the engine counts it (its compaction after the turn, say, is done first): asked until it parks.
      let parked = false;
      for (let i = 0; i < 500 && !parked; i++) if (!(parked = await session.park!())) await new Promise((r) => setTimeout(r, 5));
      assert.equal(parked, true, "parked once idle");
      const seen = events.length;
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(events.length, seen, "no event: the chat shows nothing");
      const again = await session.send(msg("p2", "after the stop"));
      assert.equal(again.accepted, "turn");
      await puppet.finish();
      await until(() => ends(events) === 2, "the second turn's end");
      const count = (text: string) => puppet.received().filter((r) => r === text).length;
      assert.equal(count("before the stop"), 1);
      assert.equal(count("after the stop"), 1);
      bracketed(events);
    });

    it("C24 the optional methods exist exactly as the capabilities say", async () => {
      const { session } = await make();
      assert.deepEqual(capsMismatch(session), []);
    });
  });
}

// ---------------------------------------------------------------- the fake engine

/** A scripted engine: acks by id; a message during a turn joins it. */
function fakeBench(caps: EngineCaps = { ...NO_CAPS, context: "replace", hostTools: "native", ack: "id", steer: "into-turn" }): Bench {
  // The engine's own state, which outlives a session (reopen).
  const delivered = new Set<string>();
  const received: string[] = [];
  let turn: string | null = null;
  let turns = 0;
  let deaf = false;
  let answer = "";
  let listeners = new Set<(e: EngineEvent) => void>();
  const emit = (e: EngineEvent) => [...listeners].forEach((l) => l(e));
  const open = (): EngineSession => {
    const sent = new Map<string, Promise<EngineAccepted>>();
    listeners = new Set();
    const own = listeners;
    return {
      caps,
      send(message) {
        const again = sent.get(message.id);
        if (again) return again;
        const p = (async (): Promise<EngineAccepted> => {
          if (delivered.has(message.id)) return { accepted: "before", turn: null };
          if (message.parts.some((x) => x.type === "image") && caps.images !== "block") throw new EngineError("protocol", "the fake engine takes no image blocks");
          if (deaf) throw new EngineError("undelivered", "the fake engine is deaf");
          delivered.add(message.id);
          received.push(message.parts.map((x) => (x.type === "text" ? x.text : x.type === "file" ? `[file: ${x.path}]` : "")).join("\n"));
          if (turn) {
            emit({ type: "turn.input", turn, message: message.id });
            return { accepted: "into-turn", turn };
          }
          turn = `f${Math.random().toString(36).slice(2, 8)}-${++turns}`;
          emit({ type: "turn.start", turn, message: message.id });
          return { accepted: "turn", turn };
        })();
        sent.set(message.id, p);
        return p;
      },
      async interrupt() {
        if (!turn) return;
        const ended = turn;
        turn = null;
        emit({ type: "turn.end", turn: ended, reason: "stopped" });
      },
      on(listener) {
        own.add(listener);
        return () => void own.delete(listener);
      },
      async close() {
        own.clear();
      },
    };
  };
  const bench: Bench = { session: open(), puppet: undefined as never };
  bench.reopen = async () => {
    await bench.session.close();
    return (bench.session = open());
  };
  // survivesRestart false: the running turn goes with the host.
  bench.restart = async () => {
    await bench.session.close();
    turn = null;
    answer = "";
    return (bench.session = open());
  };
  bench.puppet = {
    received: () => received,
    async say(parts) {
      assert.ok(turn, "a turn runs");
      for (const p of parts) emit({ type: "text", turn: turn!, block: `${turn}:0`, text: (answer = p), final: false });
    },
    async think(parts) {
      assert.ok(turn, "a turn runs");
      if (!caps.thinking) return;
      parts.forEach((p, k) => emit({ type: "thinking", turn: turn!, block: `${turn}:think`, text: p, final: k === parts.length - 1 }));
    },
    async tool(id, name, result) {
      assert.ok(turn, "a turn runs");
      emit({ type: "tool", turn: turn!, id, name, phase: "running" });
      emit({ type: "tool", turn: turn!, id, name, phase: "done", output: result.output, ...(result.isError ? { isError: true } : {}) });
    },
    async finish() {
      assert.ok(turn, "a turn runs");
      const ended = turn!;
      if (answer) emit({ type: "text", turn: ended, block: `${ended}:0`, text: answer, final: true });
      answer = "";
      turn = null;
      emit({ type: "turn.end", turn: ended, reason: "done" });
    },
    async notice() {
      assert.equal(turn, null);
      turn = `f${Math.random().toString(36).slice(2, 8)}-${++turns}`;
      emit({ type: "turn.start", turn, message: null });
    },
    deaf: () => void (deaf = true),
  };
  return bench;
}

// ---------------------------------------------------------------- today's Claude Code engine: shared puppet parts

const q = new URLSearchParams();
let n = 0; // one counter per bench kind keeps dir names short (b1, a1, s1)
let na = 0;
let ns = 0;
let np = 0;
let npi = 0;

/** A profile and a CcEngine on a CcHost of its own, as provider.ts opens one per bot. */
async function ccEngine(delivery: CcDelivery, root = join(TMP, `b${++n}`)) {
  const profile = join(root, "p");
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, "config.json"), JSON.stringify({ compactorRunner: "in-session" }));
  const host = new CcHost(join(root, "cc"));
  cleanup.push(() => host.close());
  const engine = await host.engine("kit", profile, { delivery, ackMs: 30, maxTyped: 2, tickMs: 5, env: { ...process.env, DINOBOT_USER: "Owner" } });
  return { engine, root, host };
}

/**
 * What the view and inbox mods post for the model's side of a turn, on either runtime. `taking`: the inbox mod's
 * prompt.submit report in flight (the mods report in order, so the model's side waits for it). `end` closes the turn
 * as the inbox mod's turn.complete does; `log` is the turn's compaction (the view mod's session.compact).
 */
function modPuppet(engineOf: () => CcEngine, rt: { taking: () => Promise<unknown>; end: (body: Record<string, unknown>) => Promise<void> }) {
  let last = "";
  const post = (path: string, body: Record<string, unknown>) => engineOf().handle("POST", path, q, body);
  return {
    async say(parts: string[]) {
      await rt.taking();
      for (const p of parts) await post("/event", { type: "step", answer: (last = p), partial: true });
    },
    async think(parts: string[]) {
      await rt.taking();
      for (const p of parts) await post("/event", { type: "thinking", block: "s0:b0", text: p });
    },
    async tool(id: string, name: string, result: { output: string; isError?: boolean }) {
      await rt.taking();
      await post("/event", { type: "tool", phase: "running", id, name, input: { what: name } });
      await post("/event", { type: "tool", phase: "done", id, name, input: { what: name }, output: result.output, isError: result.isError === true });
    },
    /** The turn's answer, as the view mod logs it. */
    async answer(): Promise<Array<Record<string, unknown>>> {
      await rt.taking();
      if (!last) return [];
      await post("/event", { type: "step", answer: last });
      const entries = [{ kind: "talk", text: last }];
      last = "";
      return entries;
    },
  };
}

// ---------------------------------------------------------------- over a fake TUI

class FakeTui implements CcDelivery {
  st = "idle";
  typed: string[] = [];
  deaf = false;
  engine!: CcEngine;
  /** The prompt of the running turn (typed, or the TUI's own notice): the turn's compaction logs it. */
  prompt_ = "";
  taking: Promise<unknown> = Promise.resolve();
  async state() {
    return this.st;
  }
  async sessionFile() {
    return null;
  }
  async clear() {}
  async prompt(text: string) {
    if (this.st === "blocked") return { ok: false as const, code: "agent_blocked" };
    this.typed.push(text);
    // The inbox mod's prompt.submit hook: the TUI took the typed text. It reports before herdr returns (the engine
    // allows that), so a slow machine cannot turn the ack into a late one.
    if (!this.deaf) {
      this.st = "working";
      this.prompt_ = text;
      this.taking = this.engine.handle("POST", "/turn", q, { running: true, typed: true, text, origin: "composer" });
    }
    return { ok: true as const };
  }
}

async function tuiBench(): Promise<Bench> {
  const tui = new FakeTui();
  let { engine, root, host } = await ccEngine(tui);
  tui.engine = engine;
  const mods = modPuppet(() => engine, {
    taking: () => tui.taking,
    end: async () => {},
  });
  const end = async (body: Record<string, unknown>, entries: Array<Record<string, unknown>> = []) => {
    await tui.taking;
    tui.st = "done";
    await engine.handle("POST", "/turn", q, { running: false, ...body });
    // The turn-end compaction logs the turn (the view mod's session.compact hook).
    await engine.handle("POST", "/append", q, { messages: [...(tui.prompt_ ? [{ kind: "user", text: tui.prompt_ }] : []), ...entries] });
    tui.prompt_ = "";
  };
  const launch = { interrupt: async () => void (tui.st === "working" && (await end({ answered: false, reason: "aborted" }))) };
  const newHost = async () => {
    await host.close();
    ({ engine, host } = await ccEngine(tui, root));
    tui.engine = engine;
  };
  const bench: Bench = {
    session: ccSession("kit", engine, launch, CC_TUI_CAPS),
    puppet: {
      received: () => tui.typed,
      say: mods.say,
      think: mods.think,
      tool: mods.tool,
      async finish() {
        await end({ answered: true, reason: "answer" }, await mods.answer());
      },
      async notice(text) {
        tui.st = "working";
        tui.prompt_ = text;
        tui.taking = engine.handle("POST", "/turn", q, { running: true, typed: true, text, origin: "task-notification" });
        await tui.taking;
      },
      deaf: () => void (tui.deaf = true),
      block: () => void (tui.st = "blocked"),
      unblock: () => void (tui.st = "idle"),
    },
  };
  bench.reopen = async () => {
    await bench.session.close();
    return (bench.session = ccSession("kit", engine, launch, CC_TUI_CAPS));
  };
  // The TUI in herdr lives on through a daemon restart: a new host opens the same profile, its mods post to it.
  bench.restart = async () => {
    await bench.session.close();
    await newHost();
    return (bench.session = ccSession("kit", engine, launch, CC_TUI_CAPS));
  };
  cleanup.push(() => bench.session.close());
  return bench;
}

// ---------------------------------------------------------------- Antigravity: AgyEngine (memory, inbox) over a fake agy acp

/**
 * The bots' Antigravity engine as the provider drives it: the real AgyEngine (OptChat memory, inbox journal, view, the
 * memory's MCP server) on a fake ACP agent in place of `agy acp`. Its session's send resolves when the turn starts;
 * the bench also waits for the agent to hold the prompt, as the ACP bench does. reopen: a new engine on the same
 * profile, as after a daemon restart.
 */
async function agyBench(): Promise<Bench> {
  const agent = await new FakeAgent().listen();
  cleanup.push(() => agent.close());
  const root = join(TMP, `a${++na}`);
  const profile = join(root, "p");
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, "config.json"), JSON.stringify({ compactorRunner: "in-session" }));
  let host = new AgyHost(join(root, "agy"));
  const counter = { turns: 0 };
  const delivered = new Set<string>();
  const open = async () => {
    const engine = await host.engine("kit", profile, {
      env: { ...process.env, DINOBOT_USER: "Owner" },
      // The permission cards (C12): bots auto-approve by default (--dangerously-skip-permissions); asking is the opt-in.
      askPermissions: true,
      acp: (o) => acpSession({ ...o, ...agent.sessionOptions(), timeouts: TEST_TIMEOUTS }),
      print: async () => ({ text: "summary", result: { status: "SUCCESS", response: "summary" } }),
    });
    engine.resume();
    // Running before the first message: a turn the agent starts by itself (C9) needs it.
    await engine.acp.start();
    const s = engine.session;
    const wrapped: EngineSession = {
      ...s,
      async send(message) {
        const r = await s.send(message);
        if ((r.accepted === "turn" || r.accepted === "into-turn") && !delivered.has(message.id)) {
          delivered.add(message.id);
          const k = counter.turns++;
          await until(() => agent.prompts.length > k, "the agent holding the message");
        }
        return r;
      },
    };
    return wrapped;
  };
  const bench: Bench = {
    session: await open(),
    puppet: {
      received: () => agent.received,
      say: (p) => agent.say(p),
      think: (p) => agent.think(p),
      tool: (id, name, r) => agent.tool(id, name, r),
      finish: () => agent.finish(),
      notice: (t) => agent.notice(t),
      deaf: () => void (agent.deaf = true),
      ask: (tool, input) => agent.ask(tool, input),
    },
  };
  bench.reopen = async () => {
    await host.close();
    host = new AgyHost(join(root, "agy"));
    return (bench.session = await open());
  };
  cleanup.push(() => host.close());
  return bench;
}

let nc = 0;
async function codexBench(): Promise<Bench> {
  const server = new FakeCodexServer();
  const root = join(TMP, `cx${++nc}`);
  const profile = join(root, "p");
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, "config.json"), JSON.stringify({ compactorRunner: "engine" }));
  let host = new CodexHost(join(root, "codex"));
  const counter = { received: 0 };
  const delivered = new Set<string>();
  const open = async () => {
    const engine = await host.engine("kit", profile, {
      env: { ...process.env, DINOBOT_USER: "Owner" },
      askPermissions: true,
      codex: (o) => createCodexSession({ ...o, connect: server.connect, interruptTimeoutMs: 500 }),
      complete: async () => ({ text: "summary" }),
    });
    engine.resume();
    await engine.codex.start();
    const s = engine.session;
    const wrapped: EngineSession = {
      ...s,
      async send(message) {
        const r = await s.send(message);
        if ((r.accepted === "turn" || r.accepted === "into-turn") && !delivered.has(message.id)) {
          delivered.add(message.id);
          const k = counter.received++;
          await until(() => server.received.length > k, "codex holding the message");
        }
        return r;
      },
    };
    return wrapped;
  };
  const bench: Bench = {
    session: await open(),
    puppet: {
      received: () => server.received,
      say: (p) => server.say(p),
      think: (p) => server.think(p),
      tool: (id, name, r) => server.tool(id, name, r),
      finish: () => server.finish(),
      notice: (t) => server.notice(t),
      deaf: () => void (server.deaf = true),
      ask: (tool, input) =>
        tool === "Write" || typeof input.file_path === "string"
          ? server.askFileChange(String(input.file_path ?? ""))
          : server.askCommand(String(input.command ?? tool)),
    },
  };
  bench.reopen = async () => {
    await host.close();
    host = new CodexHost(join(root, "codex"));
    return (bench.session = await open());
  };
  cleanup.push(() => host.close());
  return bench;
}

// ---------------------------------------------------------------- over the SDK runtime with a fake Claude Agent SDK

/** A pushable async queue (Claude Code's messages out). */
class Channel<T> implements AsyncIterable<T> {
  private q: T[] = [];
  private wake: (() => void) | null = null;
  private ended = false;
  push(m: T) {
    this.q.push(m);
    this.wake?.();
  }
  end() {
    this.ended = true;
    this.wake?.();
  }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      while (this.q.length) yield this.q.shift()!;
      if (this.ended) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }
}

/**
 * One query() of a fake Claude Agent SDK that runs the model's side as Claude Code with the mods would: a message it
 * reads while idle starts a turn (command_lifecycle `started`, the inbox mod's prompt.submit report); one it reads
 * while a turn runs goes into that turn (`started` before the turn's result, as the real SDK does at a tool call's
 * end); `/compact` runs the view mod's compaction; interrupt ends the turn as stopped. `world.deaf`: Claude Code drops
 * every message before it runs (command_lifecycle `cancelled`).
 */
class FakeQuery {
  readonly sent: SdkUserMessage[] = [];
  readonly out = new Channel<unknown>();
  prompt = "";
  running = false;
  taking: Promise<unknown> = Promise.resolve();
  entries: Array<Record<string, unknown>> = [];
  constructor(
    readonly options: SdkOptions,
    input: AsyncIterable<SdkUserMessage>,
    private readonly engine: () => CcEngine,
    private readonly world: { deaf: boolean },
  ) {
    void (async () => {
      for await (const m of input) this.take(m);
    })();
  }
  private take(m: SdkUserMessage) {
    const text = m.message.content;
    if (this.world.deaf && text !== "/compact") {
      this.out.push({ type: "command_lifecycle", command_uuid: m.uuid, state: "cancelled" });
      return;
    }
    this.sent.push(m);
    if (text === "/compact") {
      this.out.push({ type: "command_lifecycle", command_uuid: m.uuid, state: "started" });
      const messages = [...(this.prompt ? [{ kind: "user", text: this.prompt }] : []), ...this.entries];
      this.prompt = "";
      this.entries = [];
      this.taking = this.engine()
        .handle("POST", "/append", q, { messages })
        .then(() => {
          this.out.push({ type: "result", subtype: "success" });
          this.state("idle");
        });
      return;
    }
    this.out.push({ type: "command_lifecycle", command_uuid: m.uuid, state: "started" });
    if (this.running) {
      // Into the running turn: the inbox mod's report says so; that turn's one result ends it.
      const before = this.taking;
      this.taking = before.then(() => this.engine().handle("POST", "/turn", q, { running: true, typed: true, into: true, text, origin: "sdk" }));
      return;
    }
    this.running = true;
    this.state("running");
    this.prompt = text;
    this.taking = this.engine().handle("POST", "/turn", q, { running: true, typed: true, into: false, text, origin: "sdk" });
  }
  state(state: "running" | "idle" | "requires_action") {
    this.out.push({ type: "system", subtype: "session_state_changed", state });
  }
  [Symbol.asyncIterator]() {
    return this.out[Symbol.asyncIterator]();
  }
  /** The turn ends (the inbox mod's turn.complete), then its result. */
  async end(body: Record<string, unknown>) {
    await this.taking;
    this.running = false;
    await this.engine().handle("POST", "/turn", q, { running: false, ...body });
    this.out.push({ type: "result", subtype: body.answered ? "success" : "error_during_execution" });
  }
  async interrupt() {
    await this.end({ answered: false, reason: "aborted" });
  }
  close() {
    this.out.end();
  }
}

async function sdkBench(): Promise<Bench> {
  const root = join(TMP, `s${++ns}`);
  const cwd = join(root, "bot");
  mkdirSync(cwd, { recursive: true });
  let engine: CcEngine | undefined;
  const queries: FakeQuery[] = [];
  const world = { deaf: false };
  const bot = "kit";
  const ensureOpts = {
    cwd,
    stateDir: join(root, "state"),
    env: { HOME: root, PATH: "/usr/bin", DINOBOT_CLAUDE_BIN: join(root, "bin", "claude") },
    systemPrompt: () => "You are Kit.",
    quiet: () => true,
  };
  const runtime = async () => {
    const rt = new SdkRuntime({
      script: "/mods/start-bot.sh",
      sdk: async () => ({
        query: ({ prompt, options }) => {
          const fq = new FakeQuery(options, prompt as AsyncIterable<SdkUserMessage>, () => engine!, world);
          queries.push(fq);
          return fq;
        },
      }),
      warn: () => {},
      run: async () => ({ code: 0, stdout: JSON.stringify({ plan: { args: ["--model", "haiku"] } }), stderr: "" }),
    });
    cleanup.push(() => rt.close());
    await rt.ensure(bot, ensureOpts);
    return rt;
  };
  let rt = await runtime();
  let host: CcHost;
  ({ engine, host } = await ccEngine(rt.delivery(bot), join(TMP, `b${++n}`)));
  const engineRoot = join(TMP, `b${n}`);
  const fq = () => queries.at(-1)!;
  const mods = modPuppet(() => engine!, { taking: () => fq().taking, end: async () => {} });
  const launch = {
    interrupt: (b: string) => rt.interrupt(b),
    answer: (b: string, id: string, r: Parameters<SdkRuntime["answer"]>[2]) => rt.answer(b, id, r),
    // Idle-stop (C25): the runtime stops Claude Code; a wake starts it again as the daemon's ensure does.
    park: (b: string) => rt.park(b),
    wake: (b: string) => rt.ensure(b, ensureOpts),
  };
  const bench: Bench = {
    session: ccSession(bot, engine, launch, CC_SDK_CAPS),
    puppet: {
      received: () =>
        queries
          .flatMap((x) => x.sent)
          .map((m) => m.message.content)
          .filter((t) => t !== "/compact"),
      say: mods.say,
      think: mods.think,
      tool: mods.tool,
      async finish() {
        fq().entries.push(...(await mods.answer()));
        await fq().end({ answered: true, reason: "answer" });
      },
      async notice(text) {
        // A background task's notification: a command Claude Code starts by itself, no uuid of ours.
        fq().running = true;
        fq().state("running");
        fq().out.push({ type: "command_lifecycle", command_uuid: "task-1", state: "started" });
        fq().prompt = "";
        fq().taking = engine!.handle("POST", "/turn", q, { running: true, typed: true, into: false, text, origin: "task-notification" });
        await fq().taking;
      },
      deaf: () => void (world.deaf = true),
      ask: async (tool, input) => {
        const r = await fq().options.canUseTool!(tool, input, { signal: new AbortController().signal, toolUseID: `perm-${++np}` });
        return { allow: r.behavior === "allow" };
      },
    },
  };
  bench.reopen = async () => {
    await bench.session.close();
    return (bench.session = ccSession(bot, engine!, launch, CC_SDK_CAPS));
  };
  // The daemon restarts: Claude Code's process goes with it; the new daemon's runtime starts a new one, whose inbox mod
  // says /hello at its session start (MemoryHost.restarted).
  bench.restart = async () => {
    await bench.session.close();
    await host.close();
    await rt.close();
    fq().close();
    rt = await runtime();
    ({ engine, host } = await ccEngine(rt.delivery(bot), engineRoot));
    await engine.handle("POST", "/hello", q, {});
    return (bench.session = ccSession(bot, engine, launch, CC_SDK_CAPS));
  };
  cleanup.push(() => bench.session.close());
  return bench;
}

conformance("fake engine", async () => fakeBench());
conformance("Claude Code over a fake TUI (server/engine/cc.ts)", tuiBench);
conformance("Claude Code over the SDK runtime and a fake SDK (server/engine/cc.ts)", sdkBench);
conformance("an ACP agent with agy's rules over a fake ACP agent (server/engine/acp/session.ts)", () => acpBench(cleanup));
conformance("an ACP agent that takes image blocks (server/engine/acp/session.ts)", () => acpBench(cleanup, { imageBlocks: true }, { image: true }));
conformance("Antigravity with OptChat memory over a fake ACP agent (server/agy/engine.ts)", agyBench);
conformance("Codex with OptChat memory over a fake codex app-server (server/codex/engine.ts)", codexBench);
conformance("pi through Paseo's pi provider over a scripted pi (test/pi-bench.ts)", async () => {
  const cwd = join(TMP, `p${++npi}`);
  mkdirSync(cwd, { recursive: true });
  return piBench(cwd, cleanup);
});

describe("engine capabilities", () => {
  it("both Claude Code runtimes can host OptChat; the weakest engine cannot, and says why", () => {
    assert.deepEqual(blockers(CC_SDK_CAPS), []);
    assert.deepEqual(blockers(CC_TUI_CAPS), []);
    assert.equal(blockers(NO_CAPS).length, 3);
  });
  it("the two runtimes differ only where the contract says so", () => {
    const differ = (Object.keys(CC_SDK_CAPS) as Array<keyof EngineCaps>).filter((k) => JSON.stringify(CC_SDK_CAPS[k]) !== JSON.stringify(CC_TUI_CAPS[k]));
    assert.deepEqual(differ.sort(), ["ack", "permissions", "steer", "survivesRestart", "systemPrompt", "usage"]);
  });
  it("capsMismatch names a method that is missing or offered against the capabilities", () => {
    const s = fakeBench().session;
    assert.deepEqual(capsMismatch(s), []);
    assert.equal(capsMismatch({ ...s, caps: { ...s.caps, permissions: "ask", configure: true } }).length, 2);
    assert.equal(capsMismatch({ ...s, caps: s.caps, complete: async () => ({ text: "" }) }).length, 1);
  });
});

describe("Claude Code adapter (server/engine/cc.ts), driven by CcEngine's events", () => {
  /** A stand-in CcEngine: what ccSession reads and calls, and a way to play its events. */
  function stub() {
    const listeners = new Set<(e: CcEvent) => void>();
    const known = new Map<string, "waiting" | "done">();
    const queued: Array<[string, string]> = [];
    const engine = {
      onEvent: (l: (e: CcEvent) => void) => (listeners.add(l), () => listeners.delete(l)),
      enqueue: (text: string, id: string) => {
        if (known.has(id)) return id;
        if (text.trim()) {
          known.set(id, "waiting");
          queued.push([id, text]);
        }
        return id;
      },
      known: (id: string) => known.get(id) ?? null,
      cancel: (id: string) => known.get(id) === "waiting" && known.delete(id),
      setRun: () => {},
    };
    const play = (e: CcEvent) => [...listeners].forEach((l) => l(e));
    const session = ccSession("kit", engine as unknown as CcEngine, { interrupt: async () => {} }, CC_TUI_CAPS);
    return { session, play, known, queued, events: record(session) };
  }

  it("Claude Code's turn ends map to the contract's reasons: answer done, refusal refused, error error, abort stopped", async () => {
    const { session, play, events } = stub();
    const reasons: Array<[CcEvent, string]> = [
      [{ type: "complete", aborted: false, reason: "answer" }, "done"],
      [{ type: "complete", aborted: true, reason: "refusal", detail: "not that" }, "refused"],
      [{ type: "complete", aborted: true, reason: "error", detail: "overloaded" }, "error"],
      [{ type: "complete", aborted: true, reason: "aborted" }, "stopped"],
      [{ type: "complete", aborted: true, reason: null }, "stopped"],
    ];
    for (const [k, [end]] of reasons.entries()) {
      const p = session.send(msg(`m${k}`, "x"));
      play({ type: "started", id: `m${k}`, text: "x" });
      await p;
      play(end);
    }
    const got = events.flatMap((e) => (e.type === "turn.end" ? [e] : []));
    assert.deepEqual(
      got.map((e) => e.reason),
      reasons.map(([, r]) => r),
    );
    assert.equal(got[1]!.detail, "not that");
    assert.deepEqual(got[2]!.error, { kind: "engine", message: "overloaded" });
    bracketed(events);
  });

  it("rule 1 holds when Claude Code's events do not: a lost end, a restarted session", async () => {
    const { session, play, events } = stub();
    const a = session.send(msg("a", "x"));
    play({ type: "started", id: "a", text: "x" });
    await a;
    play({ type: "thinking", block: "b", text: "hm" });
    // Its end was lost: the next start closes it first.
    const b = session.send(msg("b", "y"));
    play({ type: "started", id: "b", text: "y" });
    await b;
    // The TUI started again mid-turn (its /hello): that turn ends, unavailable.
    play({ type: "session", restarted: true });
    bracketed(events);
    const got = events.flatMap((e) => (e.type === "turn.end" ? [e] : []));
    assert.deepEqual(
      got.map((e) => [e.reason, e.error?.kind]),
      [
        ["error", "protocol"],
        ["error", "unavailable"],
      ],
    );
    const think = events.flatMap((e) => (e.type === "thinking" ? [e] : []));
    assert.deepEqual(
      think.map((e) => [e.text, e.final]),
      [
        ["hm", false],
        ["hm", true],
      ],
      "an open thinking block is closed at its turn's end",
    );
    // Events outside any turn are dropped, never given a turn.
    play({ type: "step", answer: "stray" });
    play({ type: "tool", phase: "running", id: "t", name: "Bash" });
    assert.equal(events.filter((e) => e.type === "text" || e.type === "tool").length, 0);
  });

  it("send: logged before resolves `before`; merged with no turn resolves `before`; undelivered may be sent again", async () => {
    const { session, play, known, queued } = stub();
    known.set("old", "done");
    assert.deepEqual(await session.send(msg("old", "x")), { accepted: "before", turn: null });
    assert.equal(queued.length, 0);
    const m = session.send(msg("m", "logged with no turn"));
    play({ type: "merged", id: "m", text: "logged with no turn" });
    assert.deepEqual(await m, { accepted: "before", turn: null });
    const u = session.send(msg("u", "lost"));
    known.delete("u");
    play({ type: "undelivered", id: "u", reason: "typed 2 times and never seen" });
    await assert.rejects(u, (e: unknown) => e instanceof EngineError && e.kind === "undelivered");
    const again = session.send(msg("u", "lost"));
    play({ type: "started", id: "u", text: "lost" });
    assert.equal((await again).accepted, "turn", "a second send after undelivered is tried again");
  });

  it("send refuses an image part, a blank message, and anything after close", async () => {
    const { session } = stub();
    await assert.rejects(session.send({ id: "i", parts: [{ type: "image", data: "AAAA", mimeType: "image/png" }] }), (e: unknown) => e instanceof EngineError && e.kind === "protocol");
    await assert.rejects(session.send(msg("blank", "   ")), (e: unknown) => e instanceof EngineError && e.kind === "undelivered");
    const waiting = session.send(msg("w", "waits"));
    await session.close();
    await assert.rejects(waiting, (e: unknown) => e instanceof EngineError && e.kind === "unavailable");
    await assert.rejects(session.send(msg("late", "x")), (e: unknown) => e instanceof EngineError && e.kind === "unavailable");
  });

  it("turn ids differ between two sessions of one engine", async () => {
    const one = stub();
    const p = one.session.send(msg("a", "x"));
    one.play({ type: "started", id: "a", text: "x" });
    const two = stub();
    const r = two.session.send(msg("a", "x"));
    two.play({ type: "started", id: "a", text: "x" });
    assert.notEqual((await p).turn, (await r).turn);
  });

  it("U2: what the provider reads besides turns: the origin of input Claude Code took itself, one wait's `since`, a canceled send", async () => {
    const { session, play, events, known } = stub();
    play({ type: "started", id: null, text: "<task-notification>done</task-notification>", origin: "task-notification" });
    play({ type: "into", text: "typed in the terminal", origin: "composer" });
    play({ type: "complete", aborted: false, reason: "answer" });
    const inputs = events.flatMap((e) => (e.type === "turn.start" || e.type === "turn.input" ? [[e.type, e.message, e.origin]] : []));
    assert.deepEqual(inputs, [
      ["turn.start", null, "engine"],
      ["turn.input", null, "person"],
    ]);
    play({ type: "blocked", since: 7 });
    assert.deepEqual(events.at(-1), { type: "session", state: "blocked", since: 7 });
    let settled = false;
    void session.send(msg("c", "cancel me")).finally(() => (settled = true));
    assert.equal(known.get("c"), "waiting");
    assert.equal(session.cancel("c"), true);
    assert.equal(session.cancel("c"), false, "only a message still waiting");
    play({ type: "started", id: "c", text: "cancel me" });
    await new Promise((r) => setImmediate(r));
    assert.equal(settled, false, "a canceled send never settles: nothing of it is reported");
  });
});
