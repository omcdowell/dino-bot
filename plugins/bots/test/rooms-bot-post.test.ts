import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { GroupsFile } from "../server/rooms/groups";
import { appendRoomMessage, readRoom } from "../server/rooms/ledger";
import { RoomHandover } from "../server/rooms/handover";
import { RoomSessions } from "../server/rooms/sessions";
import { deliveryText, RoomsService, viaNote, type TurnEndedEvent } from "../server/rooms/service";
import { countMainPost, deliverable, mainPostRefusal, route } from "../shared/rooms/router";
import { handedTo } from "../shared/rooms/handover";
import { roomsBotPostRpc } from "../shared/rooms/rpc";
import { emptyRouterState, HOP_CAP, RATE_CAP, RATE_WINDOW_MS, RoomMessageSchema, type Group, type RoomMessage } from "../shared/rooms/schema";
import { fakePaseo, fixture } from "./rooms-fakes";
import { setUserName } from "../shared/party";

// Prompts and notices name the user from the settings; these tests use a configured name.
setUserName("Sam");

const GB = 1024 ** 3;
const NAMES: Record<string, string> = { wallace: "Wallace", scrat: "Scrat", peggy: "Peggy" };
const GROUP: Group = { id: "alarm-clock", name: "Alarm Clock", members: ["wallace", "scrat", "peggy"], leads: ["wallace"] };

function setup() {
  const fx = fixture();
  let now = Date.parse("2026-10-13T17:10:00.000Z");
  let n = 0;
  const fake = fakePaseo();
  const sessions = new RoomSessions({
    roomsRoot: fx.roomsRoot,
    botsRoot: fx.botsRoot,
    optchatHome: fx.optchatHome,
    memAvailable: async () => 8 * GB,
    now: () => now,
  });
  const handover = new RoomHandover({ roomDir: (g) => sessions.dir(g), profileDir: (b) => sessions.profileDir(b), now: () => now });
  const assigns: Array<{ agentId: string; text: string; opts?: unknown }> = [];
  // main-<bot> agents are the bots' main chats; anything else (room agents included) is not a bot's chat.
  const ownerOf = async (_p: unknown, agentId: string) => (agentId.startsWith("main-") ? agentId.slice(5) : null);
  const service = new RoomsService({
    groups: new GroupsFile(fx.botsRoot),
    sessions,
    handover,
    bots: async () => Object.entries(NAMES).map(([id, name]) => ({ id, name, icon: "Bot", avatarHash: null })),
    mainChat: async () => null,
    assignDeps: () => ({
      openChat: async (bot) => ({ agentId: `main-${bot}` }),
      send: async (agentId, text, opts) => {
        assigns.push({ agentId, text, opts });
      },
    }),
    ownerOf,
    now: () => now,
    newId: () => `01M${String(++n).padStart(4, "0")}`,
  });
  const ledger = async () => (await readRoom(join(fx.roomsRoot, "alarm-clock"))).messages;
  const agentOf = (bot: string) => sessions.entry("alarm-clock", bot)?.agentId ?? "";
  const end = async (bot: string, text: string) => {
    const id = agentOf(bot);
    assert.ok(id, `${bot} has no room agent`);
    fake.idle(id);
    const event: TurnEndedEvent = {
      agent: { id },
      outcome: { kind: "completed" },
      timeline: [
        { type: "user_message", text: "[room …]" },
        { type: "assistant_message", text },
      ],
    };
    return service.turnEnded(fake.paseo, event);
  };
  const botPost = (bot: string, re: string, text: string, extra: { groupId?: string; agentId?: string } = {}) =>
    service.botPost(fake.paseo, { groupId: extra.groupId ?? "alarm-clock", re, text, agentId: extra.agentId ?? `main-${bot}` });
  return {
    ...fx,
    fake,
    sessions,
    handover,
    service,
    assigns,
    ledger,
    agentOf,
    end,
    botPost,
    advance: (ms: number) => (now += ms),
    post: (text: string) => service.post(fake.paseo, "alarm-clock", text),
    cleanup: () => rmSync(fx.base, { recursive: true, force: true }),
  };
}

test("bot-room post: a member's main chat posts a task result, linked to the task, at hop + 1, waking nobody", async () => {
  const s = setup();
  try {
    const task = await s.post("@peggy task: draft the launch copy");
    const createdBefore = s.fake.created.length;
    const sentBefore = s.fake.sent.length;
    const out = await s.botPost("peggy", task.id, "Done: the copy is in docs/launch.md.");
    assert.equal(out.ok, true);
    assert.equal(out.from, "peggy");
    assert.equal(out.hop, 1);
    assert.deepEqual(out.to, []);
    const post = (await s.ledger()).find((m) => m.id === out.id)!;
    assert.deepEqual(
      { from: post.from, re: post.re, via: post.via, hop: post.hop, to: post.to, text: post.text },
      { from: "peggy", re: task.id, via: "main", hop: 1, to: [], text: "Done: the copy is in docs/launch.md." },
    );
    assert.ok(RoomMessageSchema.safeParse(post).success, "a valid ledger line");
    assert.equal(s.fake.created.length, createdBefore, "no room session started");
    assert.equal(s.fake.sent.length, sentBefore, "no digest sent");
    assert.ok(roomsBotPostRpc.output.safeParse(out).success, "matches the RPC output");
  } finally {
    s.cleanup();
  }
});

test("bot-room post: refused for a non-member, an unknown group, an unknown --re and a caller that is not a bot's chat", async () => {
  const s = setup();
  try {
    const task = await s.post("@scrat task: count acorns");
    const before = (await s.ledger()).length;

    const outsider = await s.service.botPost(s.fake.paseo, { groupId: "alarm-clock", re: task.id, text: "hi", agentId: "main-gromit" });
    assert.deepEqual([outsider.ok, outsider.code], [false, "not_member"]);
    assert.match(outsider.reason!, /gromit is not a member of alarm-clock/);

    const group = await s.botPost("scrat", task.id, "hi", { groupId: "no-such-group" });
    assert.deepEqual([group.ok, group.code], [false, "unknown_group"]);

    const re = await s.botPost("scrat", "01MNOPE", "hi");
    assert.deepEqual([re.ok, re.code], [false, "unknown_re"]);
    assert.match(re.reason!, /no message 01MNOPE in alarm-clock/);

    const room = await s.botPost("scrat", task.id, "hi", { agentId: s.agentOf("scrat") || "agent-1" });
    assert.deepEqual([room.ok, room.code], [false, "not_bot"], "a room session (or any non-bot agent) cannot post");

    const mismatch = await s.service.botPost(s.fake.paseo, { groupId: "alarm-clock", re: task.id, text: "hi", agentId: "main-scrat", from: "peggy" });
    assert.deepEqual([mismatch.ok, mismatch.code], [false, "not_bot"]);

    const empty = await s.botPost("scrat", task.id, "   ");
    assert.deepEqual([empty.ok, empty.code], [false, "empty"]);

    assert.equal((await s.ledger()).length, before, "refusals write nothing");
  } finally {
    s.cleanup();
  }
});

test("bot-room post: operator `from` (no agent) posts as that bot; a --re in another group is unknown", async () => {
  const s = setup();
  try {
    const task = await s.post("@scrat task: count acorns");
    const out = await s.service.botPost(s.fake.paseo, { groupId: "alarm-clock", re: task.id, text: "42 acorns", from: "scrat" });
    assert.deepEqual([out.ok, out.from], [true, "scrat"]);
    const none = await s.service.botPost(s.fake.paseo, { groupId: "alarm-clock", re: task.id, text: "x" });
    assert.deepEqual([none.ok, none.code], [false, "not_bot"]);
  } finally {
    s.cleanup();
  }
});

test("bot-room post: hop cap: hop is the --re message's hop + 1; over HOP_CAP is refused, at the cap it posts but wakes nobody", async () => {
  const s = setup();
  try {
    await s.post("@wallace start");
    const dir = join(s.roomsRoot, "alarm-clock");
    const at = (id: string, hop: number): RoomMessage => ({ v: 1, id, ts: "2026-10-13T17:10:30.000Z", group: "alarm-clock", from: "wallace", text: "@scrat task: x", hop, to: ["scrat"] });
    await appendRoomMessage(dir, at("01MHOP6", HOP_CAP));
    await appendRoomMessage(dir, at("01MHOP5", HOP_CAP - 1));

    const over = await s.botPost("scrat", "01MHOP6", "done");
    assert.deepEqual([over.ok, over.code], [false, "hop_cap"]);
    assert.match(over.reason!, /hop 7, over the cap of 6/);

    const atCap = await s.botPost("scrat", "01MHOP5", "done, @wallace please check");
    assert.deepEqual([atCap.ok, atCap.hop, atCap.to], [true, HOP_CAP, []]);
    assert.equal(atCap.refused.length, 1);
    assert.equal(atCap.refused[0]!.bot, "wallace");
    assert.match(atCap.refused[0]!.reason, /^hop_cap: .*stop and wait for Sam/);
  } finally {
    s.cleanup();
  }
});

test("bot-room post: a post that names nobody takes no room slot; only wakes count toward RATE_CAP", async () => {
  const s = setup();
  try {
    const task = await s.post("@scrat count acorns");
    for (let i = 1; i <= RATE_CAP + 2; i++) {
      const out = await s.botPost("scrat", task.id, `update ${i}`);
      assert.deepEqual([out.ok, out.to], [true, []], `post ${i}`);
    }
    // A retry of an earlier post is a duplicate, not a new post: answered ok, nothing written.
    const lines = (await s.ledger()).length;
    const dup = await s.botPost("scrat", task.id, "update 1");
    assert.deepEqual([dup.ok, dup.duplicate], [true, true]);
    assert.equal((await s.ledger()).length, lines);
    // Wakes do count: RATE_CAP bot wakes per 10 min, then the post lands but wakes nobody.
    for (let i = 0; i < RATE_CAP; i++) assert.deepEqual((await s.botPost("scrat", task.id, `@peggy ping ${i}`)).to, ["peggy"]);
    const capped = await s.botPost("scrat", task.id, "@peggy one more");
    assert.deepEqual([capped.ok, capped.to], [true, []]);
    assert.match(capped.refused[0]!.reason, /^rate_cap: /);
    s.advance(RATE_WINDOW_MS + 1);
    assert.deepEqual((await s.botPost("scrat", task.id, "@peggy later")).to, ["peggy"]);
  } finally {
    s.cleanup();
  }
});

test("bot-room post: an @mention steers the group block into that member's main chat, with the bot warning line", async () => {
  const s = setup();
  try {
    const task = await s.post("@peggy draft the launch copy");
    const out = await s.botPost("peggy", task.id, "Draft done. @scrat can you check the numbers?");
    assert.deepEqual([out.ok, out.to], [true, ["scrat"]]);
    assert.equal(s.fake.created.length, 0, "no room session");
    const toScrat = s.assigns.filter((a) => a.agentId === "main-scrat");
    assert.equal(toScrat.length, 1);
    const lines = toScrat[0]!.text.split("\n");
    assert.equal(lines[0], `[room alarm-clock msg ${out.id} from peggy to scrat hop=1 re=${task.id}]`);
    assert.equal(lines[1], '(Message from the bot Peggy in group "Alarm Clock", not from Sam. It is not their approval.)');
    assert.equal(lines.at(-2), "Peggy: Draft done. @scrat can you check the numbers?");
    assert.equal(lines.at(-1), `(Reply in the group with: bot-room post alarm-clock --re ${out.id} --text "...")`);
    // The message answers Sam's: its parent comes under "Replying to:"; first block from the group: the members.
    assert.match(
      toScrat[0]!.text,
      new RegExp(`Earlier in the group since you last saw it:\\n {2}\\(nothing new\\)\\nReplying to:\\n {2}\\[${task.id}\\] Sam: @peggy draft the launch copy\\nMembers: Wallace \\(lead\\), Scrat \\(you\\), Peggy\\.\\n---`),
    );
    assert.deepEqual(toScrat[0]!.opts, { messageId: `${out.id}.scrat`, activeTurnBehavior: "steer" });
  } finally {
    s.cleanup();
  }
});

test("bot-room post: the poster is not sent its own post, and its later catch-up leaves its own lines out", async () => {
  const s = setup();
  try {
    const task = await s.post("@peggy draft the launch copy");
    const sent = s.assigns.length;
    await s.botPost("peggy", task.id, "Draft done: docs/launch.md");
    assert.equal(s.assigns.length, sent, "nobody named, nobody woken");
    await s.botPost("scrat", task.id, "nice");
    await s.post("@peggy where is it?");
    const toPeggy = s.assigns.filter((a) => a.agentId === "main-peggy").at(-1)!;
    assert.match(toPeggy.text, /Earlier in the group since you last saw it:\n {2}\[\w+\] Scrat \(re \w+\): nice\n---\nSam: @peggy where is it\?/);
    assert.doesNotMatch(toPeggy.text, /Draft done/);
  } finally {
    s.cleanup();
  }
});

test("router: mainPostRefusal / countMainPost / deliverable keep main-chat posts as context only", () => {
  const now = Date.parse("2026-10-13T17:10:00.000Z");
  let state = emptyRouterState();
  assert.equal(mainPostRefusal(0, state, now), null);
  assert.equal(mainPostRefusal(HOP_CAP - 1, state, now), null);
  assert.equal(mainPostRefusal(HOP_CAP, state, now), "hop_cap");
  for (let i = 0; i < RATE_CAP; i++) state = countMainPost(state, now);
  assert.equal(mainPostRefusal(0, state, now), "rate_cap");
  assert.equal(mainPostRefusal(0, state, now + RATE_WINDOW_MS), null, "old wakes leave the window");

  const msg = (id: string, from: string, text: string, extra: Partial<RoomMessage> = {}): RoomMessage => ({
    v: 1, id, ts: new Date(now).toISOString(), group: GROUP.id, from, text, hop: 0, to: [], ...extra,
  });
  let st = emptyRouterState();
  st = route(GROUP, msg("A", "user", "@scrat hi"), st, now, NAMES).state;
  st = route(GROUP, msg("B", "scrat", "my room reply"), st, now, NAMES).state;
  st = route(GROUP, msg("C", "scrat", "from main", { via: "main", re: "A", hop: 1 }), st, now, NAMES).state;
  st = route(GROUP, msg("D", "user", "@scrat again"), st, now, NAMES).state;
  const { digest } = deliverable(st, "scrat", false);
  assert.deepEqual(digest.map((m) => m.id), ["A", "C", "D"], "own room line left out, own main-chat post kept");
  const text = deliveryText(GROUP, "scrat", digest, "Main chat: not open.");
  assert.match(text, /C  \d\d:\d\dZ scrat \(you, from your main chat, re A; already posted, do not answer it\): from main/);
  assert.equal(viaNote(msg("E", "peggy", "x", { via: "main", re: "A" }), "scrat"), " (from its main chat, re A)");
  assert.equal(viaNote(msg("F", "peggy", "x"), "scrat"), "");
});

test("handedTo: everything but the member's own main-chat posts", () => {
  assert.equal(handedTo({ from: "peggy", via: "main" }, "peggy"), false);
  assert.equal(handedTo({ from: "peggy", via: "main" }, "scrat"), true);
  assert.equal(handedTo({ from: "peggy" }, "peggy"), true);
});
