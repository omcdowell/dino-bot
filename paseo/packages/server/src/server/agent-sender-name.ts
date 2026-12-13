import { readFile } from "node:fs/promises";
import path from "node:path";

/**
 * Who an agent's notification is from: the title of push and in-app attention notifications
 * (agent-attention-notification.ts in protocol). The one place the daemon names a sender.
 *
 * The labels and files below are the bots plugin's (plugins/bots: shared/rpc.ts BOT_LABEL,
 * server/rooms/sessions.ts ROOM_LABEL, server/bots.ts botsInDir), so the name matches the bot list
 * and the chat header:
 * - Bot chat (label `bot`, or an OptChat chat in a bot folder): `.bot.json` `name` in the chat's
 *   folder, read on each notification so a rename shows at once; else the chat's title (the bot
 *   name when the chat was made); else the folder id, title-cased.
 * - Group chat member (label `room`): its title, "<Bot> · <Group>", set when the session starts
 *   (sessions are recycled within the hour, so a rename catches up quickly).
 * - Any other agent (a herdr worker or a plain Paseo agent): its own title.
 * null when nothing names it; the notification then keeps the generic "Agent …" title.
 */

export const BOT_LABEL = "bot";
export const ROOM_LABEL = "room";
export const ROOM_MEMBER_LABEL = "room-member";
const BOT_META_FILE = ".bot.json";
/** Bot chat engines: OptChat on pi, Claude Code, Antigravity, and Codex (plugins/bots shared/engines.ts). */
const OPTCHAT_PROVIDERS = new Set(["optchat", "optchat-cc", "optchat-agy", "optchat-codex"]);

export interface SenderAgent {
  cwd: string;
  provider?: string | null;
  labels?: Readonly<Record<string, string>> | null;
  config?: { title?: string | null } | null;
}

export interface ResolveAgentSenderNameInput {
  agent: SenderAgent;
  /** The agent's current title as stored (what the app shows); config.title is the one it started with. */
  storedTitle?: string | null;
}

function clean(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** bots.ts titleCase: "tweety-bird" -> "Tweety Bird". */
export function titleCaseId(id: string): string {
  return id
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join(" ");
}

async function readBotMetaName(cwd: string): Promise<string | null> {
  try {
    const meta: unknown = JSON.parse(await readFile(path.join(cwd, BOT_META_FILE), "utf8"));
    return typeof meta === "object" && meta !== null
      ? clean((meta as { name?: unknown }).name)
      : null;
  } catch {
    // No .bot.json, or not JSON: the bot list falls back the same way.
    return null;
  }
}

function isOptChat(provider: string | null | undefined): boolean {
  return typeof provider === "string" && OPTCHAT_PROVIDERS.has(provider.split("/")[0]!);
}

export async function resolveAgentSenderName(
  input: ResolveAgentSenderNameInput,
): Promise<string | null> {
  const { agent } = input;
  const labels = agent.labels ?? {};
  const title = clean(input.storedTitle) ?? clean(agent.config?.title);

  const room = clean(labels[ROOM_LABEL]);
  if (room) {
    if (title) return title;
    const member = clean(labels[ROOM_MEMBER_LABEL]);
    return member ? `${titleCaseId(member)} · ${titleCaseId(room)}` : titleCaseId(room);
  }

  const botId = clean(labels[BOT_LABEL]);
  if (botId || isOptChat(agent.provider)) {
    const metaName = await readBotMetaName(agent.cwd);
    if (metaName) return metaName;
    if (title) return title;
    return botId ? titleCaseId(botId) : null;
  }

  return title;
}
