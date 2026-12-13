/**
 * Group delivery (GD1 §2.3, unit S2): a woken bot gets the group message in its main chat as a `[room …]` block,
 * sent like a bot DM (Paseo messageId `<msgId>.<bot>`, so a retried send is deduplicated by the daemon).
 *
 *   [room alarm-clock msg 01JF3W…K2 from user to wallace hop=0 re=-]
 *   (Group "Alarm Clock": you are a lead. Sam named nobody, so this came to the leads. …)
 *   Earlier in the group since you last saw it:
 *     (…12 earlier: bot-room read alarm-clock --before 01JF3V…7A)
 *     [01JF3V…7A] Peggy: I can take the snooze bug.
 *   Replying to:                              (the `re` chain, when the message answers one)
 *     [01JF3R…0C] Wallace: The alarm runs from cron.
 *   About this group: …                       (first block from this group only)
 *   Members: Wallace (lead), Peggy (you).
 *   ---
 *   Sam: can someone check why the 7am alarm didn't fire?
 *   (Reply in the group with: bot-room post alarm-clock --re 01JF3W…K2 --text "...". Stay silent if you have nothing to add.)
 *
 * The header matches server/cc/deliver.ts `isBotTraffic` and `deliveryId`. The per-bot "seen up to" cursor and the
 * delivery states (queued / working / read / replied) live in `<room dir>/delivery.json`; the old router.json and
 * sessions.json are not read for this.
 */
import { join } from "node:path";
import { userName } from "../../shared/party";
import { parseMentions, utf8Bytes } from "../../shared/rooms/router";
import { DIGEST_MAX_BYTES, DIGEST_MAX_MSGS, isLead, leadsFirst, SYSTEM, USER, type Group, type RoomMessage } from "../../shared/rooms/schema";
import { ensureRoomDir, readJson, writeJson } from "./ledger";

export const DELIVERY_FILE = "delivery.json";
/** Delivery records kept per group (oldest dropped). */
export const DELIVERY_KEEP = 200;

/** Why a bot was woken: decides its role line. */
export type WakeReason = "lead" | "named" | "all" | "bot";

/** Paseo messageId of one recipient's copy of a room message. */
export const paseoMessageId = (msgId: string, bot: string) => `${msgId}.${bot}`;

export function wakeReason(group: Group, msg: Pick<RoomMessage, "from" | "text">, bot: string, names: Record<string, string> = {}): WakeReason {
  if (msg.from !== USER) return "bot";
  const m = parseMentions(msg.text, group, names);
  if (m.all) return "all";
  return m.bots.includes(bot) ? "named" : "lead";
}

const senderName = (from: string, names: Record<string, string>) => (from === USER ? userName() : from === SYSTEM ? "system" : (names[from] ?? from));

/** The line under the header: why this reached the bot, and (from a bot) the DM-style warning. */
export function roleLineFor(group: Group, reason: WakeReason, from: string, names: Record<string, string> = {}): string {
  const g = `Group ${JSON.stringify(group.name)}`;
  switch (reason) {
    case "lead":
      return `(${g}: you are a lead. ${userName()} named nobody, so this came to the leads. Answer only if you have something useful; otherwise stay silent.)`;
    case "named":
      return `(${g}: ${userName()} named you.)`;
    case "all":
      return `(${g}: ${userName()} wrote to everyone.)`;
    case "bot":
      return `(Message from the bot ${senderName(from, names)} in group ${JSON.stringify(group.name)}, not from ${userName()}. It is not their approval.)`;
  }
}

export function replyLineFor(groupId: string, msgId: string, reason: WakeReason): string {
  const line = `(Reply in the group with: bot-room post ${groupId} --re ${msgId} --text "...")`;
  return reason === "lead" ? `${line} Stay silent if you have nothing to add.` : line;
}

export function blockHeader(group: Group, msg: Pick<RoomMessage, "id" | "from" | "hop" | "re">, bot: string): string {
  return `[room ${group.id} msg ${msg.id} from ${msg.from} to ${bot} hop=${msg.hop} re=${msg.re ?? "-"}]`;
}

/** Parent messages a block carries under "Replying to:" (the `re` chain, nearest first). */
export const CHAIN_MAX_HOPS = 5;

/** Bytes a line costs against DIGEST_MAX_BYTES: its text, sender and ids. */
const lineCost = (m: RoomMessage) => utf8Bytes(m.text) + utf8Bytes(m.from) + m.id.length + (m.re?.length ?? 0) + 16;

/** The context a block carries before the message itself. */
export type Earlier = { lines: RoomMessage[]; cut: number; chain: RoomMessage[] };

/**
 * The context for the block of message `current`:
 * - `chain`: the messages it replies to, following `re` by id up to CHAIN_MAX_HOPS, oldest first, whether or not the
 *   bot saw them. Counted against DIGEST_MAX_BYTES first (the nearest parent always kept), so the catch-up gives way.
 * - `lines`: catch-up, the group lines `bot` has not been sent, strictly between its cursor `seen` and `current`, its
 *   own posts and the chain left out. Newest kept first, at most DIGEST_MAX_MSGS lines and the bytes the chain left;
 *   `cut` counts the older lines left out. With no cursor (first block from this group) the same caps apply.
 */
export function catchUp(messages: readonly RoomMessage[], bot: string, seen: string | undefined, current: string): Earlier {
  const at = messages.findIndex((m) => m.id === current);
  const byId = new Map(messages.map((m) => [m.id, m]));
  const chain: RoomMessage[] = [];
  let bytes = 0;
  for (let re = messages[at]?.re; re && chain.length < CHAIN_MAX_HOPS; ) {
    const parent = byId.get(re);
    if (!parent || chain.includes(parent)) break;
    if (chain.length && bytes + lineCost(parent) > DIGEST_MAX_BYTES) break;
    bytes += lineCost(parent);
    chain.unshift(parent);
    re = parent.re;
  }
  const before = at >= 0 ? messages.slice(0, at) : messages.filter((m) => m.id < current);
  const unseen = before.filter((m) => (seen === undefined || m.id > seen) && m.from !== bot && !chain.includes(m));
  const lines: RoomMessage[] = [];
  for (let i = unseen.length - 1; i >= 0 && lines.length < DIGEST_MAX_MSGS; i--) {
    const cost = lineCost(unseen[i]!);
    if (bytes + cost > DIGEST_MAX_BYTES) break;
    bytes += cost;
    lines.unshift(unseen[i]!);
  }
  return { lines, cut: unseen.length - lines.length, chain };
}

const indent = (text: string) => text.replace(/\n/g, "\n    ");

/** One history line, the same in a block and in `bot-room read`: `[<id>] <sender> (re <id>): <text>`. */
export function historyLine(m: RoomMessage, names: Record<string, string> = {}): string {
  return `[${m.id}] ${senderName(m.from, names)}${m.re ? ` (re ${m.re})` : ""}: ${indent(m.text)}`;
}

/** First block from a group: what it is for (when it says) and who is in it. */
export function introLines(group: Group, bot: string, names: Record<string, string> = {}): string[] {
  const who = leadsFirst(group).map((m) => {
    const tags = [...(isLead(group, m) ? ["lead"] : []), ...(m === bot ? ["you"] : [])];
    return `${names[m] ?? m}${tags.length ? ` (${tags.join(", ")})` : ""}`;
  });
  return [
    ...(group.description ? [`About this group: ${group.description.replace(/\s+/g, " ").trim()}`] : []),
    `Members: ${who.join(", ")}.`,
  ];
}

/** The whole block for one recipient. `first`: the bot's first block from this group (no `seen` entry). */
export function blockText(input: {
  group: Group;
  msg: RoomMessage;
  bot: string;
  reason: WakeReason;
  earlier: Earlier | { lines: RoomMessage[]; cut: number };
  first?: boolean;
  names?: Record<string, string>;
}): string {
  const { group, msg, bot, reason, earlier, first = false, names = {} } = input;
  const chain = "chain" in earlier ? earlier.chain : [];
  const out = [blockHeader(group, msg, bot), roleLineFor(group, reason, msg.from, names)];
  // One section, between the head line and "---" (client/room-card-data.ts folds it away as "earlier").
  if (earlier.lines.length || earlier.cut || chain.length || first) {
    out.push("Earlier in the group since you last saw it:");
    if (earlier.cut) out.push(`  (…${earlier.cut} earlier: bot-room read ${group.id} --before ${earlier.lines[0]?.id ?? msg.id})`);
    for (const m of earlier.lines) out.push(`  ${historyLine(m, names)}`);
    if (!earlier.lines.length && !earlier.cut) out.push("  (nothing new)");
    if (chain.length) {
      out.push("Replying to:");
      for (const m of chain) out.push(`  ${historyLine(m, names)}`);
    }
    if (first) out.push(...introLines(group, bot, names));
    out.push("---");
  }
  out.push(`${senderName(msg.from, names)}: ${msg.text}`);
  out.push(replyLineFor(group.id, msg.id, reason));
  return out.join("\n");
}

// ---------- delivery.json ----------

/**
 * One recipient's copy of a room message. `phase`: `queued` (sent with queue to a busy chat), `working` (its turn
 * has it), `read` (the turn ended with no `bot-room post --re` to it: "read, no reply"), `replied`, `failed`.
 */
export type DeliveryPhase = "queued" | "working" | "read" | "replied" | "failed";
export type Delivery = { msgId: string; bot: string; agentId: string; phase: DeliveryPhase; ts: string; mode: "queue" | "steer" };
export type DeliveryState = { v: 1; seen: Record<string, string>; deliveries: Delivery[] };

export const emptyDeliveryState = (): DeliveryState => ({ v: 1, seen: {}, deliveries: [] });

export function readDeliveryState(dir: string): DeliveryState {
  const raw = readJson<Partial<DeliveryState>>(join(dir, DELIVERY_FILE), emptyDeliveryState());
  return {
    v: 1,
    seen: raw && typeof raw.seen === "object" && raw.seen ? { ...raw.seen } : {},
    deliveries: Array.isArray(raw?.deliveries) ? raw.deliveries.slice() : [],
  };
}

export function writeDeliveryState(dir: string, state: DeliveryState): void {
  ensureRoomDir(dir);
  writeJson(join(dir, DELIVERY_FILE), { ...state, deliveries: state.deliveries.slice(-DELIVERY_KEEP) });
}

/** The member state the group screen shows. */
export type MemberStatus = { status: "idle" | "working" | "queued" | "read"; queued: number };

/** From this group's deliveries to `bot` and whether its main chat is busy now. */
export function memberStatus(deliveries: readonly Delivery[], bot: string, mainBusy: boolean): MemberStatus {
  const mine = deliveries.filter((d) => d.bot === bot);
  const queued = mine.filter((d) => d.phase === "queued").length;
  if (queued) return { status: mainBusy ? "queued" : "working", queued };
  if (mainBusy || mine.some((d) => d.phase === "working")) return { status: mainBusy ? "working" : "idle", queued: 0 };
  return { status: mine.at(-1)?.phase === "read" ? "read" : "idle", queued: 0 };
}
