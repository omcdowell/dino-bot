// The group-chat check's data: three throwaway bots, one group and a short room ledger (a user line,
// a bot reply with inline code, which the group screen draws with the host's Markdown, and system
// lines), written under the run folder. The daemon reads them through the bots plugin's own env.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const GROUP = { id: "alarm-clock", name: "Alarm Clock" };
export const BOT_REPLY = "The print file is ready at `mockups/print/clock-a1.3mf`, and the page waits on your answers.";
export const USER_TEXT = "Testing the group, can you send me something?";

const BOTS = [
  { id: "alpha", name: "Alpha", order: 10 },
  { id: "bravo", name: "Bravo", order: 20 },
  { id: "charlie", name: "Charlie", order: 30 },
];
/** A bot that is archived (in no group): the archived-sheet check opens the Archived sheet to find it. */
export const ARCHIVED_BOT = { id: "delta", name: "Delta", order: 40 };

/** Writes the bots root and the rooms root; returns the daemon env that points the plugin at them. */
export function seedGroupChat(dir) {
  const bots = join(dir, "bots");
  const rooms = join(dir, "rooms");
  const state = join(dir, "state");
  for (const b of [...BOTS, ARCHIVED_BOT]) {
    mkdirSync(join(bots, b.id), { recursive: true });
    writeFileSync(join(bots, b.id, ".bot.json"), `${JSON.stringify({ name: b.name, order: b.order, icon: "Bot" })}\n`);
    // A bot is a folder with an OptChat profile name (the groups file refuses other members).
    writeFileSync(join(bots, b.id, ".optchat-profile"), `${b.id}\n`);
  }
  writeFileSync(
    join(bots, ".groups.json"),
    `${JSON.stringify({ v: 1, groups: [{ ...GROUP, members: BOTS.map((b) => b.id), leads: ["alpha"] }] }, null, 2)}\n`,
  );
  // The home's pins and archive (plugins/bots/server/manage.ts HOME_FILE).
  writeFileSync(
    join(bots, ".home.json"),
    `${JSON.stringify({ v: 1, pins: [], archived: { [`bot:${ARCHIVED_BOT.id}`]: "2026-10-13T04:50:00.000Z" } }, null, 2)}\n`,
  );
  const t = (s) => `2026-10-13T04:53:${String(s).padStart(2, "0")}.000Z`;
  const line = (id, s, from, text, extra = {}) => ({ v: 1, id, ts: t(s), group: GROUP.id, to: [], from, text, hop: 0, ...extra });
  const ledger = [
    line("01M4SSQ44J945KNKPCZP78G8C1", 10, "owner", USER_TEXT, { to: ["alpha"] }),
    line("01M4SSQ44J945KNKPCZP78G8C2", 20, "alpha", BOT_REPLY, { hop: 1, re: "01M4SSQ44J945KNKPCZP78G8C1" }),
    line("01M4SSQ44J945KNKPCZP78G8C3", 30, "system", "Bravo is now the lead"),
    line("01M4SSQ44J945KNKPCZP78G8C4", 40, "system", "Alpha is now the lead"),
  ];
  mkdirSync(join(rooms, GROUP.id), { recursive: true });
  writeFileSync(join(rooms, GROUP.id, "room.jsonl"), ledger.map((l) => JSON.stringify(l)).join("\n") + "\n");
  mkdirSync(state, { recursive: true });
  return { PASEO_BOTS_ROOT: bots, PASEO_BOTS_ROOMS: rooms, XDG_STATE_HOME: state, XDG_CONFIG_HOME: join(dir, "config") };
}

/** The group screen as a link from outside the app (a notification or another app opens the same). */
export function groupUrl({ scheme, serverId }) {
  const q = `param.groupId=${encodeURIComponent(GROUP.id)}&param.name=${encodeURIComponent(GROUP.name)}`;
  return `${scheme}://h/${encodeURIComponent(serverId)}/plugin/bots/surface/group?${q}`;
}

/** The bots plugin's phone home as a link (the start screen the app opens on phones). */
export function homeUrl({ scheme, serverId }) {
  return `${scheme}://h/${encodeURIComponent(serverId)}/plugin/bots/surface/home`;
}
