/**
 * Group sends through the app's outbox (the agent composer's: saved on the device first, retried with the same
 * message id until the host answers, across disconnects, plugin reloads and app restarts). `rooms.post` gets the
 * id as `clientMessageId` and answers a repeat from its ledger, so a retry never posts twice.
 *
 * Paseo builds with `usePluginOutbox` / `usePluginDraft` on `@getpaseo/plugin/client/react-native` only; older
 * apps keep the direct RPC (toast + draft on failure) and the in-memory draft (group-dictation.ts keepDraft).
 * No react-native import here, so the helpers run under `tsx --test`.
 */
import type { RoomMessage } from "../shared/rooms/schema";

export type OutboxState = "sending" | "sent" | "failed";

export interface OutboxMessage {
  id: string;
  text: string;
  state: OutboxState;
  error: string | null;
  output: unknown;
  createdAt: number;
}

export interface HostOutbox {
  messages: readonly OutboxMessage[];
  send(input: { method: string; input: Record<string, unknown>; text: string; dictated?: boolean }): Promise<string>;
  retry(id: string): Promise<void>;
  remove(id: string): Promise<void>;
  settle(id: string): Promise<void>;
}

export interface HostDraft {
  text: string;
  setText(text: string): void;
  /** Some of the text was dictated (kept with the saved draft). Missing on older apps. */
  dictated?: boolean;
  markDictated?(): void;
}

export interface OutboxApi {
  usePluginOutbox(options: { serverId: string; key: string }): HostOutbox;
  usePluginDraft(options: { serverId: string; key: string }): HostDraft;
}

/** The app's outbox and saved drafts, or null on Paseo builds without them. */
export function hostOutbox(module: unknown): OutboxApi | null {
  if (!module || typeof module !== "object") return null;
  const m = module as Partial<Record<keyof OutboxApi, unknown>>;
  if (typeof m.usePluginOutbox !== "function" || typeof m.usePluginDraft !== "function") return null;
  return m as unknown as OutboxApi;
}

/** The outbox key of a group's composer. */
export function groupOutboxKey(groupId: string): string {
  return `group:${groupId}`;
}

/** The `rooms.post` answer's id, when the outbox has one. */
export function postedId(output: unknown): string | null {
  if (!output || typeof output !== "object") return null;
  const id = (output as { id?: unknown }).id;
  return typeof id === "string" ? id : null;
}

/** The bots `rooms.post` would not pass the message to (self excluded). */
export function postedRefusals(output: unknown): { bot: string; reason: string }[] {
  if (!output || typeof output !== "object") return [];
  const refused = (output as { refused?: unknown }).refused;
  if (!Array.isArray(refused)) return [];
  return refused.filter(
    (r): r is { bot: string; reason: string } =>
      !!r && typeof r === "object" && typeof r.bot === "string" && typeof r.reason === "string" && r.reason !== "self",
  );
}

/**
 * Which outbox messages still need a bubble, and which the thread already shows (settle them). The thread
 * shows a post before `rooms.post` answers (it wakes the leads after writing; group-pending.ts), so the ledger
 * line is found by its `cid`, and by the answered id as well (a lost answer leaves only the `cid`).
 *
 * Scope: only the owner's lines of `groupId` count. The host is the caller's: `messages` must be that host's
 * outbox for this group (`usePluginOutbox({ serverId, key: groupOutboxKey(groupId) })`) and `thread` that
 * host's thread, so a room of the same name on another host never settles a send.
 */
export function outboxBubbles(
  messages: readonly OutboxMessage[],
  thread: readonly RoomMessage[],
  groupId: string,
): { show: OutboxMessage[]; settle: string[] } {
  const cids = new Set<string>();
  const ids = new Set<string>();
  for (const m of thread) {
    if (m.from !== "user" || m.group !== groupId) continue;
    ids.add(m.id);
    if (m.cid) cids.add(m.cid);
  }
  const show: OutboxMessage[] = [];
  const settle: string[] = [];
  for (const msg of messages) {
    const posted = postedId(msg.output);
    if (cids.has(msg.id) || (posted !== null && ids.has(posted))) settle.push(msg.id);
    else show.push(msg);
  }
  return { show, settle };
}

/** The line under a bubble the outbox still holds. */
export function outboxLine(msg: OutboxMessage, delivery: string): string {
  if (msg.state === "failed") return `Not sent${msg.error ? `: ${msg.error}` : ""}`;
  if (msg.state === "sent") return delivery;
  // A retry waiting for the host: the message is safe on the device and goes when the host is back.
  if (msg.error) return `Waiting for the host to send to ${delivery}`;
  return `Sending to ${delivery}…`;
}
