/**
 * Group wakes as the second source of the shared wake caps (shared/wake-policy.ts): one `Wake` per bot a bot's group
 * post woke. The bots plugin counts them with DMs when a bot @names another in a group, and bot-dm counts them with
 * DMs when a bot DMs another, so two bots cannot dodge the pair cap or the hourly rate by switching channel.
 *
 * Reads the tail of every `<rooms root>/<group>/room.jsonl` synchronously (bot-dm is a short CLI).
 * Erasable TypeScript only, node: imports only: Node runs this file directly from bot-dm.
 */
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Wake } from "../../shared/wake-policy.ts";

/** Bytes of each room.jsonl read: an hour of group talk fits in far less. */
export const WAKE_TAIL_BYTES = 512 * 1024;

/** Same as server/rooms/ledger.ts roomsRoot (kept here so this file has no non-node imports). */
export function wakeRoomsRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.PASEO_BOTS_ROOMS || join(env.HOME || homedir(), ".local", "state", "bot-rooms");
}

function tail(path: string, bytes: number): string {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString("utf8");
    return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    closeSync(fd);
  }
}

/** Wakes from one room message: a bot sender's `to` list (the user's and system lines never count). */
export function wakesOf(m: { id?: unknown; from?: unknown; to?: unknown; ts?: unknown }): Wake[] {
  if (typeof m.id !== "string" || typeof m.from !== "string" || typeof m.ts !== "string" || !Array.isArray(m.to)) return [];
  if (m.from === "user" || m.from === "system") return [];
  return m.to.filter((t): t is string => typeof t === "string").map((to) => ({ id: `${m.id}.${to}`, from: m.from as string, to, ts: m.ts as string }));
}

/** Every bot-to-bot group wake since `sinceMs`, from all groups under `root`. Missing or torn files are skipped. */
export function groupWakes(root: string, sinceMs: number, bytes = WAKE_TAIL_BYTES): Wake[] {
  if (!existsSync(root)) return [];
  const out: Wake[] = [];
  let dirs: string[];
  try {
    dirs = readdirSync(root);
  } catch {
    return [];
  }
  for (const dir of dirs) {
    const path = join(root, dir, "room.jsonl");
    if (!existsSync(path)) continue;
    let text: string;
    try {
      text = tail(path, bytes);
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        for (const w of wakesOf(JSON.parse(line))) if (Date.parse(w.ts) >= sinceMs) out.push(w);
      } catch {
        // torn line
      }
    }
  }
  return out;
}
