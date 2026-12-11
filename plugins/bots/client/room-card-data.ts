import type { PluginTimelineTransformerContribution } from "@getpaseo/plugin/client";
import { z } from "zod";

/**
 * GD1 S3: a group message the plugin delivered to a bot's main chat (server/rooms/delivery.ts), shown as a
 * "Group … · from …" card, like a bot DM card, so it does not look as if the owner typed it there.
 *
 *   [room alarm-clock msg 01JF… from user to wallace hop=0 re=-]
 *   (Group "Alarm Clock": you are a lead. …)
 *   Earlier in the group since you last saw it: …
 *   Sam: can someone check …
 *   (Reply in the group with: bot-room post alarm-clock --re 01JF… --text "...") …
 */
export const ROOM_CARD_KIND = "room-card";
export const ROOM_CARD_VERSION = 1;

export const RoomCardSchema = z.object({
  groupId: z.string(),
  /** From the role line; null if it has none. */
  groupName: z.string().nullable(),
  msgId: z.string(),
  from: z.string(),
  to: z.string(),
  hop: z.number(),
  re: z.string().nullable(),
  /** The role line without its brackets (why this reached the bot), shown muted. */
  note: z.string().nullable(),
  /** The message itself ("Sam: …"): what the card shows. */
  body: z.string(),
  /** The catch-up lines ("Earlier in the group since you last saw it: …"), collapsed under the message; null if none. */
  earlier: z.string().nullable(),
});
export type RoomCardData = z.infer<typeof RoomCardSchema>;

/** The header; the same shape server/cc/deliver.ts `deliveryId` reads. */
export const ROOM_HEADER_RE =
  /^\[room ([a-z0-9][a-z0-9-]{0,40}) msg ([A-Za-z0-9_-]{4,}) from ([a-z0-9][a-z0-9_-]{0,63}) to ([a-z0-9][a-z0-9_-]{0,63}) hop=(\d+) re=(\S+)\]$/;
const ROLE_RE = /^\((?:Group "([^"\n]*)":|Message from the bot [^\n]* in group "([^"\n]*)",)[^\n]*\)$/;
/** The block's last line: the command to answer. Not part of the body. */
export const ROOM_REPLY_HINT_RE = /\n?\(Reply in the group with: bot-room post [^\n]*\)[^\n]*\s*$/;

const EARLIER_HEAD = "Earlier in the group since you last saw it:\n";

/** A `[room … msg …]` user message as card data, or null for anything else. */
export function roomCardData(text: string): RoomCardData | null {
  const newline = text.indexOf("\n");
  const head = ROOM_HEADER_RE.exec(newline === -1 ? text : text.slice(0, newline));
  if (!head) return null;
  let rest = newline === -1 ? "" : text.slice(newline + 1);
  const end = rest.indexOf("\n");
  const second = end === -1 ? rest : rest.slice(0, end);
  const role = ROLE_RE.exec(second);
  let note: string | null = null;
  let groupName: string | null = null;
  if (role) {
    note = second.slice(1, -1);
    groupName = role[1] ?? role[2] ?? null;
    rest = end === -1 ? "" : rest.slice(end + 1);
  }
  let body = rest.replace(ROOM_REPLY_HINT_RE, "").trim();
  let earlier: string | null = null;
  const cut = body.startsWith(EARLIER_HEAD) ? body.indexOf("\n---\n") : -1;
  if (cut >= 0) {
    earlier = body.slice(EARLIER_HEAD.length, cut).replace(/^ {2}/gm, "").trim() || null;
    body = body.slice(cut + 5).trim();
  }
  return {
    groupId: head[1]!,
    groupName,
    msgId: head[2]!,
    from: head[3]!,
    to: head[4]!,
    hop: Number(head[5]),
    re: head[6] === "-" ? null : head[6]!,
    note,
    body,
    earlier,
  };
}

export const roomCardTransformer: PluginTimelineTransformerContribution<"user_message"> = {
  id: "room-card",
  query: { itemType: "user_message" },
  transform({ item }) {
    const data = roomCardData(item.text);
    if (!data) return undefined;
    return { items: [{ type: "plugin", kind: ROOM_CARD_KIND, version: ROOM_CARD_VERSION, data }] };
  },
};
