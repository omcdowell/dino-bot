import { test } from "node:test";
import assert from "node:assert/strict";
import { RoomCardSchema, roomCardData, roomCardTransformer } from "../client/room-card-data";
import { dmCardData } from "../client/dm-card-data";
import { blockText, catchUp } from "../server/rooms/delivery";
import { isDmPrompt } from "../server/dm-turns";
import type { Group, RoomMessage } from "../shared/rooms/schema";
import { setUserName } from "../shared/party";

setUserName("Sam");

const G: Group = { id: "alarm-clock", name: "Alarm Clock", members: ["wallace", "scrat", "peggy"], leads: ["wallace"] };
const msg = (id: string, from: string, text: string, extra: Partial<RoomMessage> = {}): RoomMessage => ({
  v: 1, id, ts: "2026-12-11T10:00:00.000Z", group: G.id, from, text, hop: 0, to: [], ...extra,
});

test("room card: the delivered block (lead case) becomes header, role note and body, without the reply line", () => {
  const earlier = msg("01M0001", "peggy", "I can take the snooze bug.");
  const cur = msg("01M0002", "user", "can someone check why the 7am alarm didn't fire?");
  const text = blockText({ group: G, msg: cur, bot: "wallace", reason: "lead", earlier: catchUp([earlier, cur], "wallace", undefined, cur.id), names: { peggy: "Peggy" } });
  const card = roomCardData(text)!;
  assert.deepEqual(card, {
    groupId: "alarm-clock",
    groupName: "Alarm Clock",
    msgId: "01M0002",
    from: "user",
    to: "wallace",
    hop: 0,
    re: null,
    note: 'Group "Alarm Clock": you are a lead. Sam named nobody, so this came to the leads. Answer only if you have something useful; otherwise stay silent.',
    body: "Sam: can someone check why the 7am alarm didn't fire?",
    earlier: "[01M0001] Peggy: I can take the snooze bug.",
  });
  assert.ok(RoomCardSchema.safeParse(card).success);
  assert.equal(dmCardData(text), null, "not a DM card");
  assert.ok(isDmPrompt(text), "a quiet turn");
});

test("room card: from a bot, the warning line names the group; re and hop kept", () => {
  const cur = msg("01M0003", "peggy", "@wallace can you check?", { hop: 2, re: "01M0002" });
  const card = roomCardData(blockText({ group: G, msg: cur, bot: "wallace", reason: "bot", earlier: { lines: [], cut: 0 }, names: { peggy: "Peggy" } }))!;
  assert.deepEqual([card.from, card.hop, card.re, card.groupName, card.body], ["peggy", 2, "01M0002", "Alarm Clock", "Peggy: @wallace can you check?"]);
  assert.equal(card.earlier, null);
  assert.match(card.note!, /^Message from the bot Peggy in group "Alarm Clock", not from Sam/);
});

test("room card: anything else is left alone", () => {
  for (const t of ["hi", "[room alarm-clock block 01Mx msgs 01Ma-01Mb]\nx", "quote [room alarm-clock msg 01M0002 from user to wallace hop=0 re=-]", "[dm 01ABC from flint to scrat kind=info hop=1 re=-]\nhi"]) {
    assert.equal(roomCardData(t), null, t);
  }
  const out = roomCardTransformer.transform({ item: { type: "user_message", text: "[room g msg 01M0002 from user to a hop=0 re=-]\nSam: x" } } as never);
  assert.deepEqual(out, { items: [{ type: "plugin", kind: "room-card", version: 1, data: { groupId: "g", groupName: null, msgId: "01M0002", from: "user", to: "a", hop: 0, re: null, note: null, body: "Sam: x", earlier: null } }] });
});
