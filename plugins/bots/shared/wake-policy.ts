/**
 * Wake caps shared by bot-to-bot DMs (bot-dm) and group rooms: hop count per thread, the pair cap
 * (10 per pair of bots per 30 minutes, any thread) and the rate limit (20 per hour per sender ->
 * recipient). Pure functions, no I/O.
 *
 * The counters take DM ledger records plus an optional second source, `wakes`: one entry per bot
 * woken by another channel (a group post that @names a bot). Counting both together means two bots
 * cannot dodge a cap by switching between DMs and a group. Ids must be unique across both sources
 * (ULIDs are); a record seen twice (inbox and outbox, or both sources) counts once.
 */
import type { DmKind, DmMessage, DmRefusalCode, DmStatus } from "./dm-schema.ts";
import { userName } from "./party.ts";

/** 2026-10-08: 6 (was 3), now that hops are counted honestly; the pair cap is the hard loop guard. */
export const HOP_CAP = 6;
export const RATE_LIMIT_PER_HOUR = 20;
export const RATE_WINDOW_MS = 60 * 60 * 1000;
/** Backstop for lost threading: at most this many DMs between one pair of bots per window, any thread (FC and PM pairs alike; escalate exempt). */
export const PAIR_CAP = 10;
export const PAIR_WINDOW_MS = 30 * 60 * 1000;

export type Refusal = { code: DmRefusalCode; reason: string; advice: string };

/** One bot woken by `from` through a channel other than DMs (rooms: one per @named bot). */
export type Wake = { id: string; from: string; to: string; ts: string };

type Counted = Array<DmMessage | DmStatus>;

function countWhere(records: Counted, wakes: readonly Wake[], match: (from: string, to: string) => boolean, now: number, windowMs: number): number {
  const refused = new Set(records.filter((r) => r.type === "status" && r.status === "refused").map((r) => r.id));
  const seen = new Set<string>();
  const take = (id: string, from: string, to: string, ts: string) => {
    if (match(from, to) && now - Date.parse(ts) < windowMs) seen.add(id);
  };
  for (const r of records) {
    if (r.type !== "message" || refused.has(r.id)) continue;
    take(r.id, r.from, r.to, r.ts);
  }
  for (const w of wakes) take(w.id, w.from, w.to, w.ts);
  return seen.size;
}

/** DMs and wakes between two bots (either direction, any thread) in the window that were not refused. */
export function countPair(records: Counted, a: string, b: string, now: number, windowMs = PAIR_WINDOW_MS, wakes: readonly Wake[] = []): number {
  return countWhere(records, wakes, (from, to) => (from === a && to === b) || (from === b && to === a), now, windowMs);
}

export function checkPair(count: number, from: string, to: string, kind: DmKind, fc: string, cap = PAIR_CAP): Refusal | null {
  if (kind === "escalate" || count < cap) return null;
  return {
    code: "hop_cap",
    reason: `already ${count} messages between ${from} and ${to} in the last ${PAIR_WINDOW_MS / 60000} minutes (DMs and group @names together, any thread); the limit is ${cap}`,
    advice:
      !fc || from === fc
        ? `Stop the exchange here and decide, or ask ${userName()}.`
        : to === fc
          ? `Stop this exchange. If something still needs ${fc}'s decision, send one escalate that sums it up (escalations are exempt from this limit): bot-dm ${fc} --kind escalate --text 'Our exchange hit the DM limit; decision needed: …'.`
          : `Escalate to ${fc} (escalations are exempt from this limit): bot-dm ${fc} --kind escalate --text 'Exchange with ${to} hit the DM limit: …'.`,
  };
}

/** Highest hop recorded on a thread. */
export function threadHop(messages: Array<{ thread: string; hop: number }>, thread: string): number {
  return messages.filter((m) => m.thread === thread).reduce((max, m) => Math.max(max, m.hop), 0);
}

/** Messages and wakes from `from` to `to` in the last hour that were not refused. */
export function countRecent(outbox: Counted, from: string, to: string, now: number, wakes: readonly Wake[] = []): number {
  return countWhere(outbox, wakes, (f, t) => f === from && t === to, now, RATE_WINDOW_MS);
}

export function checkRate(count: number, to: string): Refusal | null {
  return count >= RATE_LIMIT_PER_HOUR
    ? {
        code: "rate_limited",
        reason: `already ${count} messages to ${to} in the last hour (DMs and group @names together); the limit is ${RATE_LIMIT_PER_HOUR}`,
        advice: "Wait, or batch what you have into one message. If this is a loop, stop and escalate.",
      }
    : null;
}
