import { test } from "node:test";
import assert from "node:assert/strict";
import type { DmMessage, DmStatus } from "../shared/dm-schema.ts";
import * as policy from "../bot-dm/policy.ts";
import {
  PAIR_CAP,
  PAIR_WINDOW_MS,
  RATE_LIMIT_PER_HOUR,
  RATE_WINDOW_MS,
  checkPair,
  countPair,
  countRecent,
  threadHop,
  type Wake,
} from "../shared/wake-policy.ts";
import { setUserName } from "../shared/party";

setUserName("Sam");

const NOW = Date.parse("2026-12-11T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
let seq = 0;
const nextId = () => `01KC00000000000000000000${String(seq++).padStart(2, "0")}`;

const dm = (from: string, to: string, ts: string, patch: Partial<DmMessage> = {}): DmMessage => ({
  v: 1,
  type: "message",
  id: nextId(),
  ts,
  from,
  to,
  kind: "info",
  thread: "01KC0000000000000000000THR",
  re: null,
  hop: 1,
  subject: "s",
  body: "b",
  attachments: [],
  expects_reply: false,
  from_agent_id: null,
  to_agent_id: null,
  origin: "test",
  ...patch,
});
const wake = (from: string, to: string, ts: string, id = nextId()): Wake => ({ id, from, to, ts });

test("bot-dm re-exports the shared helpers, so both channels use one implementation", () => {
  assert.equal(policy.countPair, countPair);
  assert.equal(policy.countRecent, countRecent);
  assert.equal(policy.checkPair, checkPair);
  assert.equal(policy.threadHop, threadHop);
  assert.equal(policy.PAIR_CAP, PAIR_CAP);
  assert.equal(policy.RATE_LIMIT_PER_HOUR, RATE_LIMIT_PER_HOUR);
});

test("countPair without wakes counts DMs both ways in the window, once each, refused ones excluded", () => {
  const a = dm("wallace", "peggy", ago(60_000));
  const b = dm("peggy", "wallace", ago(120_000));
  const refused = dm("wallace", "peggy", ago(60_000));
  const old = dm("wallace", "peggy", ago(PAIR_WINDOW_MS + 1));
  const other = dm("wallace", "scrat", ago(60_000));
  const status: DmStatus = { v: 1, type: "status", id: refused.id, ts: refused.ts, status: "refused", detail: "hop_cap" };
  // `a` appears twice, as in an inbox + outbox read.
  const records = [a, a, b, refused, status, old, other];
  assert.equal(countPair(records, "wallace", "peggy", NOW), 2);
  assert.equal(countPair(records, "peggy", "wallace", NOW), 2);
});

test("countPair adds the second source: group wakes count against the same pair cap", () => {
  const dms = Array.from({ length: 6 }, (_, i) => dm(i % 2 ? "peggy" : "wallace", i % 2 ? "wallace" : "peggy", ago(60_000)));
  const wakes = [
    ...Array.from({ length: 4 }, () => wake("wallace", "peggy", ago(30_000))),
    wake("peggy", "scrat", ago(30_000)), // other pair
    wake("wallace", "peggy", ago(PAIR_WINDOW_MS + 1)), // outside the window
  ];
  const n = countPair(dms, "wallace", "peggy", NOW, undefined, wakes);
  assert.equal(n, 10);
  assert.equal(checkPair(n, "wallace", "peggy", "info", "")?.code, "hop_cap");
  assert.equal(checkPair(countPair(dms, "wallace", "peggy", NOW), "wallace", "peggy", "info", ""), null);
  // The same wake fed twice (or an id that is also a DM) counts once.
  const dup = wake("wallace", "peggy", ago(1_000));
  assert.equal(countPair([], "wallace", "peggy", NOW, undefined, [dup, dup]), 1);
});

test("countRecent adds wakes from the sender to the recipient only", () => {
  const records = [dm("wallace", "peggy", ago(1_000)), dm("peggy", "wallace", ago(1_000))];
  const wakes = [
    wake("wallace", "peggy", ago(2_000)),
    wake("wallace", "peggy", ago(RATE_WINDOW_MS + 1)),
    wake("peggy", "wallace", ago(2_000)),
  ];
  assert.equal(countRecent(records, "wallace", "peggy", NOW), 1);
  assert.equal(countRecent(records, "wallace", "peggy", NOW, wakes), 2);
});

test("threadHop is the highest hop on the thread", () => {
  const msgs = [dm("a", "b", ago(1), { hop: 2 }), dm("b", "a", ago(1), { hop: 4 }), dm("a", "b", ago(1), { hop: 9, thread: "01KC0000000000000000000OTH" })];
  assert.equal(threadHop(msgs, "01KC0000000000000000000THR"), 4);
  assert.equal(threadHop(msgs, "01KC0000000000000000000NON"), 0);
});
