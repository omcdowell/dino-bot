import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { GroupsFile } from "../server/rooms/groups";
import { appendRoomMessage, readRoom } from "../server/rooms/ledger";
import { RoomSessions } from "../server/rooms/sessions";
import {
  assignRefusalLines,
  deliveryText,
  finalReply,
  isPass,
  mainChatLine,
  PUSH_COLLAPSE_MS,
  roleLine,
  RoomsService,
  type MainChat,
} from "../server/rooms/service";
import { blockText, catchUp, memberStatus, readDeliveryState, type Delivery } from "../server/rooms/delivery";
import { groupWakes, wakesOf } from "../server/rooms/wakes";
import { deliveryId, isBotTraffic } from "../server/cc/deliver";
import { fakePaseo, fixture } from "./rooms-fakes";
import { roomsPostRpc, roomsSendNowRpc, roomsThreadRpc } from "../shared/rooms/rpc";
import { DIGEST_MAX_MSGS, RoomMessageSchema, type Group, type RoomMessage } from "../shared/rooms/schema";
import type { DmMessage } from "../shared/dm-schema";
import type { PushRequest } from "../server/apns-push";
import { setUserName } from "../shared/party";

// Prompts and notices name the user from the settings; these tests use a configured name.
setUserName("Sam");

const GB = 1024 ** 3;
const NAMES: Record<string, string> = { wallace: "Wallace", scrat: "Scrat", peggy: "Peggy" };
const T0 = Date.parse("2026-10-13T16:40:00.000Z");

type Sent = { agentId: string; text: string; opts: { messageId: string; activeTurnBehavior: "queue" | "steer" } };

function setup(groups?: unknown) {
  const fx = fixture(undefined, groups);
  let now = T0;
  let n = 0;
  const fake = fakePaseo();
  const sessions = new RoomSessions({
    roomsRoot: fx.roomsRoot,
    botsRoot: fx.botsRoot,
    optchatHome: fx.optchatHome,
    memAvailable: async () => 8 * GB,
    now: () => now,
  });
  const main = new Map<string, MainChat>();
  const sent: Sent[] = [];
  const forced: Array<{ agentId: string; messageId: string }> = [];
  let forceResult = "forced";
  const unreachable = new Set<string>();
  const dm = new Map<string, DmMessage[]>();
  const pushes: PushRequest[] = [];
  const changes: string[] = [];
  const errors: unknown[] = [];
  const service = new RoomsService({
    groups: new GroupsFile(fx.botsRoot),
    sessions,
    bots: async () => Object.entries(NAMES).map(([id, name]) => ({ id, name, icon: "Bot", avatarHash: null })),
    mainChat: async (_p, bot) => main.get(bot) ?? null,
    assignDeps: () => {
      throw new Error("assignDeps is not used for delivery when deliverDeps is set");
    },
    deliverDeps: () => ({
      openChat: async (bot) => {
        if (unreachable.has(bot)) throw new Error("no chat");
        return { agentId: `main-${bot}` };
      },
      send: async (agentId, text, opts) => {
        sent.push({ agentId, text, opts });
      },
      forceQueued: async (agentId, messageId) => {
        forced.push({ agentId, messageId });
        return { result: forceResult };
      },
    }),
    dmRecords: (bot) => dm.get(bot) ?? [],
    push: { notify: async (req) => void pushes.push(req) },
    ownerOf: async (_p, agentId) => (agentId.startsWith("main-") ? agentId.slice(5) : null),
    onChange: (g) => changes.push(g),
    onError: (e) => errors.push(e),
    now: () => now,
    newId: () => `01M${String(++n).padStart(4, "0")}`,
  });
  const ledger = async (g = "alarm-clock") => (await readRoom(join(fx.roomsRoot, g))).messages;
  const to = (bot: string) => sent.filter((x) => x.agentId === `main-${bot}`);
  const ended = (bot: string, msgIds: string[]) =>
    service.turnEnded(fake.paseo, {
      agent: { id: `main-${bot}` },
      outcome: { kind: "completed" },
      timeline: [
        ...msgIds.map((id) => ({ type: "user_message", text: `[room alarm-clock msg ${id} from user to ${bot} hop=0 re=-]\n…` })),
        { type: "assistant_message", text: "done" },
      ],
    });
  const member = async (bot: string) => (await service.thread(fake.paseo, "alarm-clock")).members.find((m) => m.botId === bot)!;
  return {
    ...fx,
    fake,
    service,
    main,
    sent,
    forced,
    setForce: (r: string) => (forceResult = r),
    unreachable,
    dm,
    pushes,
    changes,
    errors,
    ledger,
    to,
    ended,
    member,
    advance: (ms: number) => (now += ms),
    post: (text: string, opts: { now?: boolean; clientMessageId?: string; dictated?: boolean } = {}) => service.post(fake.paseo, "alarm-clock", text, opts),
    botPost: (bot: string, re: string, text: string) => service.botPost(fake.paseo, { groupId: "alarm-clock", re, text, agentId: `main-${bot}` }),
    cleanup: () => rmSync(fx.base, { recursive: true, force: true }),
  };
}

test("Sam with no @name: only the lead gets the block in its main chat, queued, messageId <msgId>.<bot>", async () => {
  const s = setup();
  try {
    const out = await s.post("when is the launch?");
    assert.deepEqual(out, { id: "01M0001", to: ["wallace"], assigned: [], refused: [] });
    assert.equal(s.sent.length, 1);
    assert.equal(s.fake.created.length, 0, "no room session");
    assert.deepEqual(s.sent[0]!.opts, { messageId: "01M0001.wallace", activeTurnBehavior: "queue" });
    assert.equal(
      s.sent[0]!.text,
      [
        "[room alarm-clock msg 01M0001 from user to wallace hop=0 re=-]",
        '(Group "Alarm Clock": you are a lead. Sam named nobody, so this came to the leads. Answer only if you have something useful; otherwise stay silent.)',
        // First block from the group: who is in it.
        "Earlier in the group since you last saw it:",
        "  (nothing new)",
        "Members: Wallace (lead, you), Scrat, Peggy.",
        "---",
        "Sam: when is the launch?",
        '(Reply in the group with: bot-room post alarm-clock --re 01M0001 --text "...") Stay silent if you have nothing to add.',
      ].join("\n"),
    );
    // The header is bot traffic to the Claude Code bridge, and carries the delivery id it dedupes on.
    assert.ok(isBotTraffic(s.sent[0]!.text));
    assert.equal(deliveryId(s.sent[0]!.text), "01M0001");
    const [line] = await s.ledger();
    assert.deepEqual([line!.from, line!.to], ["user", ["wallace"]]);
    assert.ok(s.changes.includes("alarm-clock"));
  } finally {
    s.cleanup();
  }
});

test("Sam's @name wakes only that member (named line); @all every member (everyone line); no lead tail on either", async () => {
  const s = setup();
  try {
    const named = await s.post("@scrat date?");
    assert.deepEqual(named.to, ["scrat"]);
    assert.equal(s.to("wallace").length, 0, "the lead is not woken");
    const lines = s.to("scrat")[0]!.text.split("\n");
    assert.equal(lines[1], '(Group "Alarm Clock": Sam named you.)');
    assert.equal(lines.at(-1), `(Reply in the group with: bot-room post alarm-clock --re ${named.id} --text "...")`);
    const all = await s.post("@all standup");
    assert.deepEqual(all.to, ["wallace", "scrat", "peggy"]);
    for (const bot of ["wallace", "scrat", "peggy"]) {
      const block = s.to(bot).at(-1)!.text;
      assert.match(block, /^\[room alarm-clock msg 01M0002 from user to \w+ hop=0 re=-\]\n\(Group "Alarm Clock": Sam wrote to everyone\.\)/);
      assert.doesNotMatch(block, /Stay silent/);
    }
  } finally {
    s.cleanup();
  }
});

test("Send now: rooms.post with now steers instead of queueing", async () => {
  const s = setup();
  try {
    await s.post("@peggy stop, wrong file", { now: true });
    assert.deepEqual(s.to("peggy")[0]!.opts.activeTurnBehavior, "steer");
    assert.ok(roomsPostRpc.input.parse({ groupId: "g", text: "x", now: true }).now);
  } finally {
    s.cleanup();
  }
});

test("catch-up: a block carries the group lines the bot has not been sent since its last block, own lines left out", async () => {
  const s = setup();
  try {
    const a = await s.post("@scrat first");
    await s.post("@peggy something for peggy");
    await s.botPost("scrat", a.id, "my answer");
    await s.botPost("peggy", a.id, "peggy chimes in");
    await s.post("@scrat second");
    const block = s.to("scrat").at(-1)!.text;
    assert.match(block, /\nEarlier in the group since you last saw it:\n {2}\[01M0002\] Sam: @peggy something for peggy\n {2}\[01M0004\] Peggy \(re 01M0001\): peggy chimes in\n---\nSam: @scrat second\n/);
    assert.doesNotMatch(block, /my answer/);
    assert.doesNotMatch(block, /@scrat first/, "already sent");
    // The next block starts after this one.
    await s.post("@scrat third");
    assert.doesNotMatch(s.to("scrat").at(-1)!.text, /Earlier in the group/);
  } finally {
    s.cleanup();
  }
});

test("catch-up caps: newest DIGEST_MAX_MSGS lines, then '(…n earlier)'; multi-line text is indented", () => {
  const group: Group = { id: "g", name: "G", members: ["a", "b"], leads: ["a"] };
  const m = (i: number, from = "user", text = `line ${i}`): RoomMessage => ({ v: 1, id: `01M${String(i).padStart(4, "0")}`, ts: "2026-10-13T16:40:00.000Z", group: "g", from, text, hop: 0, to: [] });
  const msgs = Array.from({ length: 30 }, (_, i) => m(i + 1));
  const cur = m(31, "user", "@b now");
  const { lines, cut } = catchUp([...msgs, cur], "b", undefined, cur.id);
  assert.equal(lines.length, DIGEST_MAX_MSGS);
  assert.equal(cut, 10);
  assert.equal(lines[0]!.text, "line 11");
  const text = blockText({ group, msg: cur, bot: "b", reason: "named", earlier: catchUp([m(1, "a", "two\nlines"), cur], "b", undefined, cur.id) });
  assert.match(text, /\n {2}\[01M0001\] a: two\n {4}lines\n---\n/);
  // The cut line names the command that pages back from the oldest line shown.
  assert.match(
    blockText({ group, msg: cur, bot: "b", reason: "named", earlier: { lines, cut } }),
    /\n {2}\(…10 earlier: bot-room read g --before 01M0011\)\n {2}\[01M0011\] Sam: line 11\n/,
  );
});

test("busy bot: Sam's lines queue; member shows queued n with the pending ids; turn_ended marks read, the next queued one works", async () => {
  const s = setup();
  try {
    s.main.set("wallace", { status: "running", lastActivityAt: "2026-10-13T16:39:00.000Z" });
    const one = await s.post("one");
    const two = await s.post("two");
    assert.deepEqual(s.to("wallace").map((x) => x.opts.activeTurnBehavior), ["queue", "queue"]);
    let w = await s.member("wallace");
    assert.deepEqual([w.status, w.queued, w.pending, w.state], ["queued", 2, [one.id, two.id], "queued"]);
    // The running turn (not a group one) ends; the daemon starts the first queued message: it is working.
    assert.equal(await s.ended("wallace", []), true);
    w = await s.member("wallace");
    assert.deepEqual([w.status, w.queued, w.pending], ["queued", 1, [two.id]]);
    // That turn ends with no post: read, no reply. The next one works.
    await s.ended("wallace", [one.id]);
    s.main.set("wallace", { status: "idle", lastActivityAt: "2026-10-13T16:41:00.000Z" });
    w = await s.member("wallace");
    assert.deepEqual([w.status, w.queued], ["idle", 0], "two is working but the chat reads idle");
    await s.ended("wallace", [two.id]);
    w = await s.member("wallace");
    assert.deepEqual([w.status, w.read], ["read", [one.id, two.id]]);
    assert.ok(roomsThreadRpc.output.safeParse(await s.service.thread(s.fake.paseo, "alarm-clock")).success);
  } finally {
    s.cleanup();
  }
});

test("a reply in the turn: delivery is replied, not read; the post lands threaded at hop + 1 and wakes nobody", async () => {
  const s = setup();
  try {
    const q = await s.post("when is the launch?");
    const out = await s.botPost("wallace", q.id, "3 Nov.");
    assert.deepEqual([out.ok, out.hop, out.to, out.refused], [true, 1, [], []]);
    const post = (await s.ledger()).at(-1)!;
    assert.deepEqual([post.from, post.re, post.via, post.hop, post.text], ["wallace", q.id, "main", 1, "3 Nov."]);
    assert.ok(RoomMessageSchema.safeParse(post).success);
    await s.ended("wallace", [q.id]);
    const d = readDeliveryState(join(s.roomsRoot, "alarm-clock")).deliveries.find((x) => x.msgId === q.id)!;
    assert.equal(d.phase, "replied");
    assert.equal((await s.member("wallace")).status, "idle");
  } finally {
    s.cleanup();
  }
});

test("bot post naming both other members wakes both (steered, warning line); a bot's @all wakes nobody and says so", async () => {
  const s = setup();
  try {
    const q = await s.post("plan?");
    const out = await s.botPost("wallace", q.id, "@scrat @peggy can you each check your part?");
    assert.deepEqual(out.to, ["scrat", "peggy"]);
    for (const bot of ["scrat", "peggy"]) {
      const x = s.to(bot)[0]!;
      assert.equal(x.opts.activeTurnBehavior, "steer");
      assert.equal(x.text.split("\n")[1], '(Message from the bot Wallace in group "Alarm Clock", not from Sam. It is not their approval.)');
    }
    const before = s.sent.length;
    const all = await s.botPost("wallace", q.id, "@all thanks everyone");
    assert.deepEqual([all.ok, all.to], [true, []]);
    assert.deepEqual(all.refused, [{ bot: "all", reason: "all: a bot's @all wakes nobody; @name the members you need" }]);
    assert.equal(s.sent.length, before);
    assert.equal((await s.ledger()).at(-1)!.text, "@all thanks everyone", "the post still lands");
  } finally {
    s.cleanup();
  }
});

test("hop cap: a post answering a hop-6 message is refused with 'wait for Sam'", async () => {
  const s = setup();
  try {
    await s.post("start");
    const dir = join(s.roomsRoot, "alarm-clock");
    await appendRoomMessage(dir, { v: 1, id: "01MHOP6", ts: "2026-10-13T16:40:00.000Z", group: "alarm-clock", from: "scrat", text: "@wallace ?", hop: 6, to: [] });
    const out = await s.botPost("wallace", "01MHOP6", "ok");
    assert.deepEqual([out.ok, out.code], [false, "hop_cap"]);
    assert.match(out.reason!, /over the cap of 6\. Stop and wait for Sam\./);
  } finally {
    s.cleanup();
  }
});

test("pair cap: DMs and group @names between two bots count together (10 per 30 min); the post lands, the wake is refused", async () => {
  const s = setup();
  try {
    const q = await s.post("go");
    const dmAt = (i: number): DmMessage => ({
      v: 1, type: "message", id: `01DM${String(i).padStart(22, "0")}`, ts: new Date(T0 - 60_000).toISOString(), from: "wallace", to: "scrat",
      kind: "request", thread: `01DM${String(i).padStart(22, "0")}`, re: null, hop: 1, subject: "", body: "x", attachments: [],
      expects_reply: true, from_agent_id: null, to_agent_id: null, origin: "test",
    });
    s.dm.set("wallace", Array.from({ length: 6 }, (_, i) => dmAt(i)));
    // 4 group wakes (spread so the room's own 6-per-10-min cap does not trip first) + 6 DMs = 10.
    for (let i = 0; i < 4; i++) assert.deepEqual((await s.botPost("wallace", q.id, `@scrat ping ${i}`)).to, ["scrat"]);
    const capped = await s.botPost("wallace", q.id, "@scrat @peggy one more");
    assert.deepEqual(capped.to, ["peggy"]);
    assert.equal(capped.refused[0]!.bot, "scrat");
    assert.match(capped.refused[0]!.reason, /^pair_cap: already 10 messages between wallace and scrat in the last 30 minutes \(DMs and group @names together/);
    const line = (await s.ledger()).at(-1)!;
    assert.deepEqual(line.refused, [{ bot: "scrat", reason: "pair_cap" }]);
    // The wakes are what bot-dm counts on its side.
    const wakes = groupWakes(s.roomsRoot, T0 - 1);
    assert.equal(wakes.filter((w) => w.from === "wallace" && w.to === "scrat").length, 4);
    assert.deepEqual(wakesOf({ id: "X", from: "user", to: ["a"], ts: "t" }), [], "Sam's wakes never count");
  } finally {
    s.cleanup();
  }
});

test("an unreachable main chat gets a system line in the group; the others still get theirs", async () => {
  const s = setup();
  try {
    s.unreachable.add("scrat");
    const out = await s.post("@scrat @peggy hello");
    assert.deepEqual(out.to, ["scrat", "peggy"]);
    assert.equal(s.to("peggy").length, 1);
    const sys = (await s.ledger()).find((m) => m.from === "system")!;
    assert.match(sys.text, /^Could not reach Scrat's main chat \(no chat\)/);
    assert.equal(sys.re, out.id);
  } finally {
    s.cleanup();
  }
});

test("rooms.send-now: each bot still holding the message queued gets it forced in", async () => {
  const s = setup();
  try {
    s.main.set("scrat", { status: "running", lastActivityAt: "2026-10-13T16:39:00.000Z" });
    s.main.set("peggy", { status: "running", lastActivityAt: "2026-10-13T16:39:00.000Z" });
    const m = await s.post("@scrat @peggy look at this");
    s.setForce("not_queued");
    const one = await s.service.sendNow(s.fake.paseo, "alarm-clock", m.id, "peggy");
    assert.deepEqual(one, { forced: [], notQueued: ["peggy"], failed: [] });
    s.setForce("forced");
    const rest = await s.service.sendNow(s.fake.paseo, "alarm-clock", m.id);
    assert.deepEqual(rest, { forced: ["scrat"], notQueued: [], failed: [] });
    assert.deepEqual(s.forced, [
      { agentId: "main-peggy", messageId: `${m.id}.peggy` },
      { agentId: "main-scrat", messageId: `${m.id}.scrat` },
    ]);
    assert.equal((await s.member("scrat")).queued, 0);
    assert.ok(roomsSendNowRpc.input.safeParse({ groupId: "alarm-clock", msgId: m.id }).success);
  } finally {
    s.cleanup();
  }
});

test("push: one per bot reply; a second reply to the same message within 60 s replaces it (same collapse id, both names)", async () => {
  const s = setup();
  try {
    const q = await s.post("@wallace @peggy thoughts?");
    await s.botPost("wallace", q.id, "Looks fine.");
    s.advance(20_000);
    await s.botPost("peggy", q.id, "Agree.");
    // A push goes out after the lock; wait for both.
    for (let i = 0; i < 50 && s.pushes.length < 2; i++) await new Promise((r) => setImmediate(r));
    assert.deepEqual(
      s.pushes.map((p) => [p.sender, p.title, p.body, p.collapseId]),
      [
        ["wallace", "Alarm Clock", "Wallace: Looks fine.", `room.alarm-clock.${q.id}`],
        ["peggy", "Alarm Clock", "Wallace and Peggy replied in Alarm Clock", `room.alarm-clock.${q.id}`],
      ],
    );
    assert.deepEqual(s.pushes[0]!.data, { kind: "room", groupId: "alarm-clock", msgId: q.id });
    s.advance(PUSH_COLLAPSE_MS + 1);
    await s.botPost("wallace", q.id, "One more thing.");
    for (let i = 0; i < 50 && s.pushes.length < 3; i++) await new Promise((r) => setImmediate(r));
    assert.equal(s.pushes[2]!.body, "Wallace: One more thing.", "a new window");
  } finally {
    s.cleanup();
  }
});

test("retire sweep: the first call archives old room-session agents (labels room / room-member) once", async () => {
  const s = setup();
  try {
    s.fake.agents.set("old-room", { id: "old-room", cwd: "/x", labels: { room: "alarm-clock", "room-member": "wallace" }, status: "idle" });
    s.fake.agents.set("main-wallace", { id: "main-wallace", cwd: "/x", labels: { bot: "wallace" }, status: "idle" });
    await s.service.list(s.fake.paseo);
    await s.service.retiredDone();
    assert.deepEqual(s.fake.archived, ["old-room"]);
    await s.service.list(s.fake.paseo);
    assert.deepEqual(s.fake.archived, ["old-room"]);
  } finally {
    s.cleanup();
  }
});

test("memberStatus: idle / working / queued n / read", () => {
  const d = (phase: Delivery["phase"], msgId = "m"): Delivery => ({ msgId, bot: "a", agentId: "x", phase, ts: "t", mode: "queue" });
  assert.deepEqual(memberStatus([], "a", false), { status: "idle", queued: 0 });
  assert.deepEqual(memberStatus([], "a", true), { status: "working", queued: 0 });
  assert.deepEqual(memberStatus([d("queued"), d("queued", "n")], "a", true), { status: "queued", queued: 2 });
  assert.deepEqual(memberStatus([d("read")], "a", false), { status: "read", queued: 0 });
  assert.deepEqual(memberStatus([d("read"), d("replied", "n")], "a", false), { status: "idle", queued: 0 });
});

test("list: groups with members and the last line as preview", async () => {
  const s = setup();
  try {
    const q = await s.post("@wallace what's the plan?");
    await s.botPost("wallace", q.id, "Ship on 3 Nov.");
    const { groups } = await s.service.list(s.fake.paseo);
    assert.equal(groups.length, 1);
    assert.equal(groups[0]!.name, "Alarm Clock");
    assert.deepEqual(groups[0]!.leads, ["wallace"]);
    assert.deepEqual(groups[0]!.members.map((m) => [m.botId, m.name]), [["wallace", "Wallace"], ["scrat", "Scrat"], ["peggy", "Peggy"]]);
    assert.equal(groups[0]!.lastPreview, "Wallace: Ship on 3 Nov.");
    await s.botPost("wallace", q.id, "| Day | Task |\n|---|---|\n| **Mon** | ship |");
    assert.equal((await s.service.list(s.fake.paseo)).groups[0]!.lastPreview, "Wallace: Day · Task Mon · ship");
  } finally {
    s.cleanup();
  }
});

test("turn_ended for an agent with no group deliveries is ignored", async () => {
  const s = setup();
  try {
    assert.equal(await s.service.turnEnded(s.fake.paseo, { agent: { id: "other" }, outcome: { kind: "completed" }, timeline: [] }), false);
  } finally {
    s.cleanup();
  }
});

// DS2: the app outbox retries a group post with the same clientMessageId until the host answers.
test("rooms.post: a retried clientMessageId is answered from the ledger, written and delivered once", async () => {
  const s = setup();
  try {
    const first = await s.post("ship it today?", { clientMessageId: "m-1" });
    const changesAfterFirst = s.changes.length;
    const again = await s.post("ship it today?", { clientMessageId: "m-1" });
    assert.deepEqual(again, { id: first.id, to: first.to, assigned: [], refused: [], duplicate: true });
    assert.equal((await s.ledger()).filter((m) => m.from === "user").length, 1);
    assert.equal(s.sent.length, 1, "the lead gets it once");
    assert.equal(s.changes.length, changesAfterFirst + 1);
    const other = await s.post("ship it today?", { clientMessageId: "m-2" });
    assert.notEqual(other.id, first.id);
  } finally {
    s.cleanup();
  }
});

test("DM1 group chat: a dictated post reaches the room and the lead marked [dictated]; a typed one is not", async () => {
  const s = setup();
  try {
    await s.post("when is the launch?", { dictated: true });
    assert.equal((await s.ledger())[0]!.text, "[dictated] when is the launch?");
    assert.match(s.sent[0]!.text, /\nSam: \[dictated\] when is the launch\?\n/);
    await s.post("typed one");
    assert.equal((await s.ledger()).at(-1)!.text, "typed one");
  } finally {
    s.cleanup();
  }
});

test("roleLine and assignRefusalLines", () => {
  const g = { id: "g", name: "G", members: ["a", "b"], leads: ["a"] };
  assert.match(roleLine(g, "a", { a: "Ann" }), /^\(You are a lead: you get every message from user.*PASS.*You may assign a member a task/);
  assert.doesNotMatch(roleLine(g, "a", { a: "Ann" }), /other lead/);
  assert.equal(
    roleLine(g, "b", { a: "Ann" }),
    `(You are not a lead; Ann is. You get messages from user \(Sam\) only when they @name you or @all. Do not write "@Name task:": only the lead can assign tasks.)`,
  );
  const g3 = { id: "g", name: "G", members: ["a", "b", "c"], leads: ["a", "c"] };
  assert.match(roleLine(g3, "a", { a: "Ann", c: "Cy" }), /The other lead is Cy\./);
  assert.equal(
    roleLine(g3, "b", { a: "Ann", c: "Cy" }),
    `(You are not a lead; Ann and Cy are. You get messages from user \(Sam\) only when they @name you or @all. Do not write "@Name task:": only leads can assign tasks.)`,
  );
  assert.deepEqual(assignRefusalLines(g3, "b", [{ bot: "a", reason: "not_lead" }], { a: "Ann", b: "Bo", c: "Cy" }), [
    "Only the leads (Ann and Cy) can assign tasks; Bo's task: stays in the room.",
  ]);
  assert.deepEqual(
    assignRefusalLines(g, "a", [
      { bot: "x", reason: "not_member" },
      { bot: "b", reason: "hop_cap" },
      { bot: "b", reason: "rate_cap" },
    ]),
    ["x is not in this group; no task sent.", "Task not sent to b's main chat (too many bot hops).", "Task not sent to b's main chat (too many bot wakes in 10 min)."],
  );
  assert.deepEqual(assignRefusalLines(g, "b", [{ bot: "a", reason: "not_lead" }, { bot: "all", reason: "not_lead" }]), [
    "Only a (the lead) can assign tasks; b's task: stays in the room.",
  ]);
});

test("finalReply / isPass / mainChatLine / deliveryText helpers", () => {
  assert.equal(
    finalReply([
      { type: "user_message", text: "q" },
      { type: "assistant_message", text: "let me look" },
      { type: "tool_call" },
      { type: "assistant_message", text: "3 " },
      { type: "assistant_message", text: "Nov." },
    ]),
    "3 Nov.",
  );
  assert.equal(finalReply([{ type: "assistant_message", text: "old" }, { type: "user_message", text: "new" }]), "");
  assert.equal(finalReply([]), "");
  for (const p of ["PASS", " pass. ", "**PASS**"]) assert.ok(isPass(p), p);
  assert.ok(!isPass("PASS on that, but 3 Nov"));
  assert.equal(mainChatLine(null), "Main chat: not open.");
  assert.equal(mainChatLine({ status: "running", lastActivityAt: "2026-10-13T16:02:30Z" }), "Main chat: busy, last turn 16:02Z.");
  const text = deliveryText(
    { id: "g", name: "G", members: ["a", "b"], leads: ["a"] },
    "a",
    [{ v: 1, id: "X", ts: "2026-10-13T16:41:00Z", group: "g", from: "b", text: "line1\nline2", hop: 1, to: ["a"] }],
    "Main chat: idle.",
  );
  assert.match(text, /^\[room g to a msgs=1 hop=1\]/);
  assert.match(text, /X  16:41Z b: line1\n    line2/);
});

// DS2: the app outbox retries a group post with the same clientMessageId until the host answers. A retry of a post
// the room already wrote (answer lost on a dropped socket, or the app died before it heard) must not post twice
// or wake the leads again.

test("rooms.post input takes the outbox clientMessageId (optional for older apps)", () => {
  assert.ok(roomsPostRpc.input.safeParse({ groupId: "alarm-clock", text: "hi", clientMessageId: "m-1" }).success);
  assert.ok(roomsPostRpc.input.safeParse({ groupId: "alarm-clock", text: "hi" }).success);
  const parsed = roomsPostRpc.input.parse({ groupId: "alarm-clock", text: "hi", clientMessageId: "m-1" });
  assert.equal(parsed.clientMessageId, "m-1");
});

test("DM1 group chat: rooms.post takes the dictated flag", () => {
  const parsed = roomsPostRpc.input.parse({ groupId: "alarm-clock", text: "hi", dictated: true });
  assert.equal((parsed as { dictated?: boolean }).dictated, true);
});
