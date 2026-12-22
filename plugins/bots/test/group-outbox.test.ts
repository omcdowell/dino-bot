import { test } from "node:test";
import assert from "node:assert/strict";
import { groupOutboxKey, hostOutbox, outboxBubbles, outboxLine, postedRefusals, type OutboxMessage } from "../client/group-outbox";
import { normaliseThread } from "../client/group-cache";
import type { RoomMessage } from "../shared/rooms/schema";

const msg = (over: Partial<OutboxMessage>): OutboxMessage => ({
  id: "m-1",
  text: "ship it?",
  state: "sending",
  error: null,
  output: null,
  createdAt: 0,
  ...over,
});
const line = (over: Partial<RoomMessage>): RoomMessage => ({
  v: 1,
  id: "01M1",
  ts: "2026-11-28T10:00:00.000Z",
  group: "g1",
  from: "user",
  text: "ship it?",
  hop: 0,
  to: [],
  ...over,
});

test("hostOutbox: older apps (no outbox API) keep the direct send", () => {
  assert.equal(hostOutbox({ usePluginDictation() {} }), null);
  assert.equal(hostOutbox({ usePluginOutbox() {} }), null, "outbox without saved drafts");
  assert.equal(hostOutbox(undefined), null);
  const api = { usePluginOutbox() {}, usePluginDraft() {} };
  assert.equal(hostOutbox(api), api);
});

test("groupOutboxKey matches the dictation key", () => {
  assert.equal(groupOutboxKey("alarm-clock"), "group:alarm-clock");
});

test("outboxBubbles: a post the thread shows (by cid, before rooms.post answers) is settled, not shown twice", () => {
  const waiting = msg({ id: "m-1" });
  const other = msg({ id: "m-2", text: "second" });
  const { show, settle } = outboxBubbles([waiting, other], [line({ cid: "m-1" })], "g1");
  assert.deepEqual(settle, ["m-1"]);
  assert.deepEqual(show.map((m) => m.id), ["m-2"]);
});

test("outboxBubbles: by the answered id too; the same text without the id is not a match", () => {
  const sent = msg({ id: "m-1", state: "sent", output: { id: "01M9", to: [], assigned: [], refused: [] } });
  assert.deepEqual(outboxBubbles([sent], [line({ id: "01M9" })], "g1").settle, ["m-1"]);
  // The user sent the same words again: the older line must not swallow the new bubble.
  assert.deepEqual(outboxBubbles([msg({ id: "m-3" })], [line({ cid: "m-1" })], "g1").show.length, 1);
  // Bots' lines never settle an owner post.
  assert.deepEqual(outboxBubbles([msg({ id: "m-1" })], [line({ from: "wallace", cid: "m-1" })], "g1").settle, []);
});

test("outboxLine: sending, waiting for the host, failed", () => {
  assert.equal(outboxLine(msg({}), "Wallace"), "Sending to Wallace…");
  assert.equal(outboxLine(msg({ error: "Transport not connected" }), "Wallace"), "Waiting for the host to send to Wallace");
  assert.equal(outboxLine(msg({ state: "failed", error: "Unknown group" }), "Wallace"), "Not sent: Unknown group");
});

test("postedRefusals: drops self and junk", () => {
  assert.deepEqual(
    postedRefusals({ refused: [{ bot: "wallace", reason: "busy" }, { bot: "me", reason: "self" }, { nope: 1 }] }),
    [{ bot: "wallace", reason: "busy" }],
  );
  assert.deepEqual(postedRefusals(null), []);
});

// Codex review item 3: the rooms.post answer was lost (dropped socket), so the outbox has no answered id. The
// thread (read through normaliseThread, as the screen reads it) shows the post with its cid: one bubble, not two.
test("outboxBubbles: a post whose rooms.post answer was lost: 10 bubbles for 10 messages, not 11", () => {
  const wire = {
    messages: [
      ...Array.from({ length: 9 }, (_, i) => line({ id: `01M${i}`, from: i % 2 ? "wallace" : "user", text: `m${i}` })),
      line({ id: "01M9", text: "ship it?", cid: "m-1" }),
    ],
    members: [],
  };
  const thread = normaliseThread(JSON.parse(JSON.stringify(wire)), "g1");
  const lost = msg({ id: "m-1", state: "sending", error: "Transport not connected", output: null });
  const { show, settle } = outboxBubbles([lost], thread.messages, "g1");
  assert.equal(thread.messages.length + show.length, 10);
  assert.deepEqual(settle, ["m-1"]);
});

test("outboxBubbles: settles only a line of this room (same cid in another room does not count)", () => {
  const pending = msg({ id: "m-1" });
  assert.deepEqual(outboxBubbles([pending], [line({ group: "g2", cid: "m-1" })], "g1"), { show: [pending], settle: [] });
  const sent = msg({ id: "m-1", state: "sent", output: { id: "01M9" } });
  assert.deepEqual(outboxBubbles([sent], [line({ group: "g2", id: "01M9" })], "g1").settle, []);
  assert.deepEqual(outboxBubbles([pending], [line({ group: "g1", cid: "m-1" })], "g1").settle, ["m-1"]);
});
