// The chat-search-history check's data: the group-chat fixture's bot "alpha" gets an OptChat log of
// 1,200 entries over three days, with QUERY said once near the start, and an archived Claude Code
// chat (provider optchat-cc) seeded in the daemon's home. A reopened bot chat replays only the
// newest 400 entries, and an archived one is not loaded at all: only the provider's search over the
// whole log finds the words. Nothing starts an engine: the check only searches.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const QUERY = "marmalade sandwich";
export const DEEP_TEXT = "Keep the marmalade sandwich for the bear.";
export const CHAT_ID = "chat-search-archived";
const BOT = "alpha";
const AT = "2026-10-04T09:00:00.000Z";

/**
 * Writes the bot's log under `optchatHome` (default `<dir>/optchat`; the layer passes its short
 * run-wide OPTCHAT_HOME, as the profile lock socket under it must stay within macOS's 103-byte cap)
 * and the archived chat's record in the daemon home.
 * Returns the daemon env that points the bots plugin at the log (OPTCHAT_HOME).
 * @param {{ dir: string, daemonHome: string, botsRoot: string, optchatHome?: string }} o
 */
export function seedChatSearch(o) {
  const optchat = o.optchatHome ?? join(o.dir, "optchat");
  const main = join(optchat, "profiles", BOT, "main");
  mkdirSync(main, { recursive: true });
  const kinds = ["user", "talk", "tool", "echo"];
  for (let day = 0; day < 3; day++) {
    const lines = [];
    for (let i = day * 400; i < day * 400 + 400; i++) {
      const kind = kinds[i % 4];
      const text = i === 5 ? DEEP_TEXT : `${kind} line ${i}`;
      const date = new Date(Date.UTC(2026, 9, 1 + day, 0, 0, i % 400)).toISOString();
      lines.push(JSON.stringify({ i, kind, text, size: text.length, date }));
    }
    writeFileSync(join(main, `2026-10-0${day + 1}.jsonl`), `${lines.join("\n")}\n`);
  }
  const data = { version: 1, data: { bot: BOT } };
  const cwd = join(o.botsRoot, BOT);
  const agents = join(o.daemonHome, "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(
    join(agents, `${CHAT_ID}.json`),
    `${JSON.stringify({
      id: CHAT_ID,
      provider: "optchat-cc",
      cwd,
      createdAt: AT,
      updatedAt: AT,
      lastActivityAt: AT,
      title: "Alpha",
      labels: { bot: BOT },
      lastStatus: "closed",
      config: null,
      persistence: {
        provider: "optchat-cc",
        sessionId: `plugin:${JSON.stringify(data)}`,
        metadata: { pluginProviderPersistence: data, cwd },
      },
      archivedAt: AT,
    })}\n`,
  );
  return { OPTCHAT_HOME: optchat };
}

/** The bots plugin's phone home, where the search sits in the "⋯" menu (a link from outside the app). */
export function botsHomeUrl({ scheme, serverId }) {
  return `${scheme}://h/${encodeURIComponent(serverId)}/plugin/bots/surface/home`;
}
