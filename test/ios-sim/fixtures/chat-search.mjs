// The chat-search-history check's data: the group-chat fixture's bot "alpha" gets an OptChat log of
// 1,200 entries over three days, with QUERY said once near the start, and an archived Claude Code
// chat (provider optchat-cc) seeded in the daemon's home. A reopened bot chat replays only the
// newest 400 entries, and an archived one is not loaded at all: only the provider's search over the
// whole log finds the words. Nothing starts an engine: the check only searches.
//
// The chat-search-drop check's data, on the same bot, shaped like a real bot's history (14 Dec: the
// largest log was 52 day files, 41 MB; most 20-50 files, 1-8 MB): 50 older day files of about 160 KB
// each, user and talk lines with long tool and echo output between them, with DROP_QUERY said once on
// an early day; and the bot's archived Antigravity chat next to its archived Claude Code one. Both
// engines persist the same session (the bot) and replay the same log, so a hit in it is one row.
// The newest three days stay the ones above, so the screens that show the bot do not change.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const QUERY = "marmalade sandwich";
export const DEEP_TEXT = "Keep the marmalade sandwich for the bear.";
export const CHAT_ID = "chat-search-archived";
export const DROP_QUERY = "quince lantern";
export const DROP_TEXT = "Hang the quince lantern by the north gate.";
export const AGY_CHAT_ID = "chat-search-archived-agy";
const BOT = "alpha";
const AT = "2026-10-04T09:00:00.000Z";
const OLD_DAYS = 50;
const OLD_LINES_PER_DAY = 400;
const FILLER = "the plan step file check build note test tree page list";

/** A line `size` characters long or so, of plain filler words, never DROP_QUERY's. */
function filler(seed, size) {
  const words = FILLER.split(" ");
  let text = "";
  for (let k = seed; text.length < size; k += 7) text += `${words[k % words.length]} `;
  return text.trim();
}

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
  // The older history: day files before the three above, oldest first, DROP_TEXT on the fifth.
  for (let day = 0; day < OLD_DAYS; day++) {
    const start = Date.UTC(2026, 7, 12 + day);
    const lines = [];
    for (let n = 0; n < OLD_LINES_PER_DAY; n++) {
      const i = -((OLD_DAYS - day) * OLD_LINES_PER_DAY) + n;
      const kind = kinds[n % 4];
      // Tool and echo output is the bulk of a real log; what was said is short.
      const size = kind === "tool" || kind === "echo" ? 600 + ((n * 37) % 900) : 40 + ((n * 13) % 200);
      const text = day === 4 && n === 101 ? DROP_TEXT : filler(i + n, size);
      const date = new Date(start + n * 60_000).toISOString();
      lines.push(JSON.stringify({ i, kind, text, size: text.length, date }));
    }
    const name = new Date(start).toISOString().slice(0, 10);
    writeFileSync(join(main, `${name}.jsonl`), `${lines.join("\n")}\n`);
  }
  const data = { version: 1, data: { bot: BOT } };
  const cwd = join(o.botsRoot, BOT);
  const agents = join(o.daemonHome, "agents");
  mkdirSync(agents, { recursive: true });
  // The Antigravity chat sorts after the Claude Code one (same time, id after): CHAT_ID owns the log.
  for (const [id, provider] of [
    [CHAT_ID, "optchat-cc"],
    [AGY_CHAT_ID, "optchat-agy"],
  ]) {
    writeFileSync(
      join(agents, `${id}.json`),
      `${JSON.stringify({
        id,
        provider,
        cwd,
        createdAt: AT,
        updatedAt: AT,
        lastActivityAt: AT,
        title: "Alpha",
        labels: { bot: BOT },
        lastStatus: "closed",
        config: null,
        persistence: {
          provider,
          sessionId: `plugin:${JSON.stringify(data)}`,
          metadata: { pluginProviderPersistence: data, cwd },
        },
        archivedAt: AT,
      })}\n`,
    );
  }
  return { OPTCHAT_HOME: optchat };
}

/** The bots plugin's phone home, where the search sits in the "⋯" menu (a link from outside the app). */
export function botsHomeUrl({ scheme, serverId }) {
  return `${scheme}://h/${encodeURIComponent(serverId)}/plugin/bots/surface/home`;
}
