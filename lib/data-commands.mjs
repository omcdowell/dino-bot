// `dinobot data where | export | delete | reindex`: the user's data, as files they can read, take away
// and erase. Plain ESM, no dependencies (node:sqlite for the index, the system `tar` for archives).
// Every path comes from the one resolver (data-root.mjs via layout().data).
//
// Truth is files: data/chats/<id>/log.jsonl + meta.json (the daemon writes them, see README.md
// below), data/ledger/usage-<yyyy-mm>.jsonl, data/bots/<bot>/, the daemon's agent records and the
// chat images and uploads. index.sqlite is derived: `reindex` rebuilds it from the files, byte for
// byte the same for the same files (contract C5), and deleting it loses nothing.
//
// The bots plugin calls exportData / deleteData / summary for the phone's Settings → Your data
// (found through DINOBOT_HOME/app/installer/lib/data-commands.mjs, like phone-signin.mjs).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { setPriority } from "node:os";
import { createInterface } from "node:readline";
import { botsRoot as resolveBotsRoot, dataPaths, realDir } from "./data-root.mjs";

export const FORMAT_VERSION = 1;
const INDEX_VERSION = 1;

// ------------------------------------------------------------------ paths

/** Every path the data commands touch, from the resolver. */
export function paths(env = process.env, root) {
  const d = dataPaths(env, root);
  const paseoHome = env.PASEO_HOME || join(d.root, "paseo");
  return {
    ...d,
    botsRoot: resolveBotsRoot(env, d.root),
    paseoHome,
    agents: join(paseoHome, "agents"),
    schedules: join(paseoHome, "schedules"),
    chatImages: join(paseoHome, "chat-images"),
    uploads: join(paseoHome, "uploads"),
    daemonConfig: join(paseoHome, "config.json"),
    envFile: join(d.root, "daemon.env"),
    // OptChat keeps each bot's profile (memory, sessions) outside the data root, as lib/util.mjs does.
    optchatHome: env.OPTCHAT_HOME || join(env.HOME || dirname(d.root), ".optchat"),
    piSessions: piSessionsDir(env, d.root),
  };
}

/**
 * pi's sessions folder (pi and OptChat bots' transcripts): pi's folder is PI_CODING_AGENT_DIR (the
 * caller's env, else daemon.env, where setup writes engines.pi.dir), else DINOBOT_HOME/pi; its
 * settings.json may name another sessionDir.
 */
function piSessionsDir(env, root) {
  let fromDaemon = null;
  try {
    fromDaemon = /^PI_CODING_AGENT_DIR=(.*)$/m.exec(readFileSync(join(root, "daemon.env"), "utf8"))?.[1]?.trim() || null;
  } catch {}
  const dir = env.PI_CODING_AGENT_DIR?.trim() || fromDaemon || join(root, "pi");
  const set = readJson(join(dir, "settings.json"))?.sessionDir;
  return typeof set === "string" && set.trim() ? resolve(dir, set.replace(/^~(?=\/|$)/, env.HOME || "~")) : join(dir, "sessions");
}

/** A pi session file's header line (`{type: "session", id, cwd}`), or null. Reads at most 64 kB. */
function piHeader(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(65536);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const line = buf.subarray(0, n).toString("utf8").split("\n")[0];
    const h = JSON.parse(line);
    return h?.type === "session" ? h : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** pi session files (absolute) whose working folder belongs to `bot` (by the header's cwd). */
export function piSessionsOfBot(P, bot) {
  const out = [];
  for (const r of walk(P.piSessions)) {
    if (!r.endsWith(".jsonl")) continue;
    const f = join(P.piSessions, r);
    if (botOf(P, piHeader(f)?.cwd) === bot) out.push(f);
  }
  return out;
}

/** pi's file for a session id: `<id>.jsonl` or `<timestamp>_<id>.jsonl`, exactly. */
const piFileOf = (name, sessionId) => name === `${sessionId}.jsonl` || name.endsWith(`_${sessionId}.jsonl`);

// ------------------------------------------------------------------ small helpers

const lexists = (p) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};
const isDir = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};
const list = (dir) => {
  try {
    return readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch {
    return [];
  }
};
const sha256File = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
const writeAtomic = (p, data, mode = 0o600) => {
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, data, { mode });
  renameSync(tmp, p);
};
export const human = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} kB` : `${n} B`);

/** Files under `dir` (relative paths, sorted; symlinks are listed, not followed). */
function* walk(dir, rel = "") {
  for (const d of list(join(dir, rel))) {
    const r = rel ? join(rel, d.name) : d.name;
    if (d.isDirectory()) yield* walk(dir, r);
    else yield r;
  }
}
function dirBytes(dir) {
  let n = 0;
  for (const r of walk(dir)) {
    try {
      n += lstatSync(join(dir, r)).size;
    } catch {}
  }
  return n;
}

/**
 * Lines of a JSONL file. A last line without its newline is a write cut short by a crash: it is
 * skipped (the writer truncates it before its next append). Bad lines are counted, not thrown.
 */
export function readJsonl(file) {
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return { rows: [], bad: 0, partial: false };
  }
  const parts = text.split("\n");
  const partial = parts.at(-1) !== "";
  parts.pop();
  const rows = [];
  let bad = 0;
  for (const line of parts) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      bad++;
    }
  }
  return { rows, bad, partial };
}

// ------------------------------------------------------------------ the inventory (what is there)

/** The daemon's agent records (one per chat), by id. */
export function agentRecords(P) {
  const out = new Map();
  for (const proj of list(P.agents)) {
    if (!proj.isDirectory()) continue;
    for (const f of list(join(P.agents, proj.name))) {
      if (!f.isFile() || !f.name.endsWith(".json")) continue;
      const rec = readJson(join(P.agents, proj.name, f.name));
      if (rec?.id) out.set(rec.id, { ...rec, file: join(P.agents, proj.name, f.name) });
    }
  }
  return out;
}

/** The bot a working folder belongs to (first folder under the bots root), or null. */
export function botOf(P, cwd) {
  if (!cwd) return null;
  const rel = relative(realDir(P.botsRoot), realDir(cwd));
  if (!rel || rel.startsWith("..") || rel.startsWith(sep) || resolve(rel) === rel) return null;
  const name = rel.split(sep)[0];
  return name.startsWith(".") ? null : name;
}

/** Bot folders (not dot folders such as .trash, .cc). */
export function bots(P) {
  return list(P.botsRoot)
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name);
}

/** Every chat: its normalised log and meta (data/chats) joined with the daemon's record. */
export function chats(P) {
  const recs = agentRecords(P);
  const ids = new Set([...recs.keys(), ...list(P.chats).filter((d) => d.isDirectory()).map((d) => d.name)]);
  const out = [];
  for (const id of [...ids].sort()) {
    const meta = readJson(join(P.chats, id, "meta.json")) ?? {};
    const rec = recs.get(id) ?? null;
    const cwd = meta.cwd ?? rec?.cwd ?? null;
    out.push({
      id,
      title: meta.title ?? rec?.title ?? null,
      bot: meta.bot ?? botOf(P, cwd),
      engine: meta.engine ?? rec?.provider ?? null,
      model: meta.model ?? rec?.config?.model ?? null,
      cwd,
      createdAt: meta.createdAt ?? rec?.createdAt ?? null,
      archivedAt: rec?.archivedAt ?? null,
      sessionId: meta.sessionId ?? rec?.persistence?.sessionId ?? null,
      record: rec?.file ?? null,
      dir: lexists(join(P.chats, id)) ? join(P.chats, id) : null,
    });
  }
  return out;
}

/** Media ids (sha256) and upload paths a chat's log refers to. */
export function chatMedia(P, id) {
  const images = new Set();
  const files = new Set();
  for (const row of readJsonl(join(P.chats, id, "log.jsonl")).rows) {
    for (const im of row.images ?? []) if (typeof im?.id === "string") images.add(im.id);
    for (const f of row.files ?? []) if (typeof f?.path === "string") files.add(f.path);
  }
  return { images, files };
}

/** Files of one image id in chat-images (original, -full.jpg, thumbs, ThumbHash and display copies). */
function imageFiles(P, ids) {
  if (!ids.size) return [];
  const out = [];
  for (const r of walk(P.chatImages)) {
    const id = basename(r).slice(0, 64);
    if (ids.has(id)) out.push(join(P.chatImages, r));
  }
  return out;
}

/**
 * Ledger files: usage-<yyyy-mm>.jsonl, which the daemon and OptChat append to, and
 * usage-<yyyy-mm>.<bot>.jsonl, which a one-bot export carries (so restoring it never overwrites
 * the month files). Readers drop repeated ids, so a line in both counts once.
 */
export const LEDGER_FILE = /^usage-\d{4}-\d{2}(\..+)?\.jsonl$/;
function ledgerFiles(P) {
  return list(P.ledger)
    .filter((d) => d.isFile() && LEDGER_FILE.test(d.name))
    .map((d) => join(P.ledger, d.name));
}

/** A bot's OptChat profile folder (named in the bot's .optchat-profile, else the bot), or null. */
function optchatProfile(P, bot) {
  let name = bot;
  try {
    name = readFileSync(join(P.bots, bot, ".optchat-profile"), "utf8").trim() || bot;
  } catch {}
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(name)) return null;
  const dir = join(P.optchatHome, "profiles", name);
  return isDir(dir) ? dir : null;
}

/** "1 chat", "2 chats". */
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ------------------------------------------------------------------ where

export function where(P) {
  const lines = [];
  const row = (what, p, note = "") => lines.push(`${what.padEnd(16)} ${p}${lexists(p) ? (isDir(p) ? `  (${human(dirBytes(p))})` : `  (${human(statSync(p).size)})`) : "  (none yet)"}${note ? `  ${note}` : ""}`);
  row("data root", P.root);
  row("README", P.readme, "what every file is");
  row("bots", P.botsRoot, P.botsRoot === P.bots ? "" : "(old layout; `data migrate` moves it)");
  row("chat logs", P.chats, "log.jsonl + meta.json per chat");
  row("usage ledger", P.ledger, "usage-<yyyy-mm>.jsonl");
  row("chat records", P.agents, "the daemon's record per chat");
  row("images", P.chatImages);
  row("uploads", P.uploads);
  row("schedules", P.schedules);
  row("OptChat profiles", join(P.optchatHome, "profiles"), "outside the data root; in exports as optchat/");
  row("index", P.index, "derived; `data reindex` rebuilds it");
  row("config", P.config);
  row("secrets", P.envFile, "and secrets/; never exported without --with-secrets");
  row("logs", P.logs);
  return lines;
}

// ------------------------------------------------------------------ README.md in the data root

export function readmeText(product = "dinobot") {
  return `# Your ${product} data

This folder (DINOBOT_HOME, default \`~/.${product}\`) holds everything ${product} keeps about your bots and
chats. It is plain files: read them with a text editor, \`jq\`, DuckDB or pandas. \`${product} data where\`
lists every place with its size. This file is rewritten on each start and update.

| Path | What | Format |
|---|---|---|
| \`data/bots/<bot>/\` | each bot's workspace: AGENTS.md, memory, skills, avatar, settings (\`~/bots\` links here) | Markdown, JSON |
| \`data/chats/<id>/log.jsonl\` | every chat, normalised: one JSON object per message, tool call and turn | JSONL, append-only |
| \`data/chats/<id>/meta.json\` | the chat's title, bot, engine, model, folder, created | JSON |
| \`data/ledger/usage-<yyyy-mm>.jsonl\` | the one usage ledger: tokens and cost per turn, per chat, bot and engine | JSONL, append-only |
| \`paseo/agents/<project>/<id>.json\` | the daemon's record per chat (what it reopens on start) | JSON |
| \`paseo/chat-images/\` | images in chats, by sha256 of the original, plus thumbnails | image files |
| \`paseo/uploads/\` | files sent from the phone | as sent |
| \`paseo/schedules/\` | scheduled jobs | JSON |
| \`index.sqlite\` | derived index (search, sidebar, usage views). Safe to delete; \`${product} data reindex\` rebuilds it | SQLite |
| \`config.json\` | ${product}'s settings: \`retention.mediaDays\` (images and uploads; 0, the default, keeps them forever), \`retention.logDays\` (14) | JSON |
| \`secrets/\` | the daemon's key, password hash, session and push tokens, pairing-ticket key, local credential, git tokens (folder 0700, files 0600; the old names in \`paseo/\` link here for one release). Never in an export unless \`--with-secrets\`; never deleted by \`data delete\` | |
| \`daemon.env\`, \`paseo/*.pem\`… | the daemon's password and settings, other keys. Never in an export unless \`--with-secrets\` | |
| \`logs/\` | daemon logs, kept 14 days | text |
| \`app/\`, \`bin/\`, \`cache/\` | the installed program and caches, not your data | |

Raw engine transcripts stay in each engine's own store (Claude Code: \`data/bots/.cc/<bot>/claude-config/projects/\`;
pi and OptChat: \`pi/sessions/\`, or the folder \`PI_CODING_AGENT_DIR\` in daemon.env names).

## data/chats/<id>/log.jsonl (format ${FORMAT_VERSION})

One JSON object per line, appended by the daemon as the chat happens. A line is written whole or not
at all; a last line without a newline (a crash mid-write) is ignored by readers and trimmed by the writer.

Every line: \`v\` (${FORMAT_VERSION}), \`seq\` (1, 2, 3… within the chat), \`ts\` (ISO 8601 time), \`kind\`, and:

| kind | fields |
|---|---|
| \`user\` | \`text\`; \`images\` [{\`id\` (sha256), \`mimeType\`, \`fileName\`?}]; \`files\` [{\`fileName\`, \`mimeType\`, \`size\`, \`path\`}] |
| \`assistant\` | \`text\` (the whole reply, joined from the streamed parts) |
| \`reasoning\` | \`text\` |
| \`tool\` | \`callId\`, \`name\`, \`status\` (completed, failed, canceled), \`error\`?, \`images\`? |
| \`turn\` | \`status\` (completed, failed, canceled), \`usage\`? {\`inputTokens\`, \`cachedInputTokens\`, \`outputTokens\`, \`totalCostUsd\`} as the engine reports it (running totals for its session) |
| \`error\`, \`notice\` | \`message\` |
| \`compaction\` | \`trigger\`?, \`preTokens\`? |

## data/ledger/usage-<yyyy-mm>.jsonl (format ${FORMAT_VERSION})

The one source for token and cost figures: the chat's cost on the phone and OptChat's usage page both
add these lines up. One line per model call or turn: \`v\`, \`id\` (unique), \`ts\`, \`chat\` (id or null),
\`bot\` (or null), \`engine\`, \`model\`, \`role\` (main, compactor, subagent, import), \`session\`,
\`input\`, \`output\`, \`cacheRead\`, \`cacheWrite\` (tokens) and \`costUsd\`.
The daemon writes \`main\` lines (the difference since the last line of that chat); OptChat writes the
other roles (compaction, sub-agents, imports), which no engine total includes.

## Commands

- \`${product} data where\`: every place above with its size.
- \`${product} data export [--bot B] [--with-secrets] [--out FILE]\`: one \`.tar.gz\` of your data (bots, chats,
  ledger, images, uploads, records, config; secrets only with \`--with-secrets\`), with this README and
  \`export-manifest.json\` (every file with its sha256). To restore by hand: \`${product} stop\`, then
  \`tar -xzf <file> -C ~/.${product}\`, move its \`optchat/\` folder (OptChat profiles) to \`~/.optchat/\`, then
  \`${product} data reindex\` and \`${product} start\`.
- \`${product} data delete --chat ID | --bot B | --all\`: erases the files, the ledger lines, the images and
  uploads no other chat uses, the engine transcripts (a bot's pi and OptChat sessions too, found by their
  folder) and a bot's OptChat profile. Asks first. Keeps config and secrets.
- \`${product} data reindex\`: rebuilds \`index.sqlite\` from the files.
`;
}

export function writeReadme(P, product) {
  const text = readmeText(product);
  if (readFileSync(P.readme, { encoding: "utf8", flag: "a+" }) === text) return false;
  writeAtomic(P.readme, text, 0o644);
  return true;
}

// ------------------------------------------------------------------ index.sqlite (derived)

const SCHEMA = `
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
CREATE TABLE bots(name TEXT PRIMARY KEY, files INTEGER, bytes INTEGER) WITHOUT ROWID;
CREATE TABLE chats(id TEXT PRIMARY KEY, title TEXT, bot TEXT, engine TEXT, model TEXT, cwd TEXT, created TEXT, archived TEXT, session TEXT, lines INTEGER, last_ts TEXT, last_text TEXT) WITHOUT ROWID;
CREATE TABLE media(id TEXT, chat TEXT, kind TEXT, PRIMARY KEY(id, chat)) WITHOUT ROWID;
CREATE TABLE usage(id TEXT PRIMARY KEY, ts TEXT, chat TEXT, bot TEXT, engine TEXT, model TEXT, role TEXT, input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER, cost_usd REAL) WITHOUT ROWID;
CREATE VIRTUAL TABLE messages USING fts5(chat UNINDEXED, seq UNINDEXED, kind UNINDEXED, ts UNINDEXED, text);
CREATE VIEW usage_by_bot AS SELECT bot, engine, substr(ts,1,7) AS month, sum(input) AS input, sum(output) AS output, sum(cost_usd) AS cost_usd FROM usage GROUP BY bot, engine, month;
CREATE VIEW sidebar AS SELECT id, title, bot, last_ts, last_text FROM chats WHERE archived IS NULL ORDER BY last_ts DESC;
`;

/** Ledger rows (deduplicated by id, in file then line order). */
export function ledgerRows(P) {
  const seen = new Set();
  const out = [];
  for (const f of ledgerFiles(P)) {
    for (const r of readJsonl(f).rows) {
      if (!r || typeof r.id !== "string" || seen.has(r.id)) continue;
      seen.add(r.id);
      out.push(r);
    }
  }
  return out;
}

/**
 * What the index is built from, read once with lstat: per bot the files and bytes the bots table
 * stores, and a signature of every input. A bots file counts by path and size (all the index keeps
 * of it); a chat's log.jsonl and meta.json, an agent record and a ledger file count by size, mtime,
 * ctime and inode (their content is indexed). The same files give the same signature.
 */
export function indexInputs(P) {
  const h = createHash("sha256");
  const add = (...parts) => h.update(`${parts.join("\0")}\n`);
  const sig = (p) => {
    try {
      const s = lstatSync(p);
      return `${s.size}:${s.mtimeMs}:${s.ctimeMs}:${s.ino}`;
    } catch {
      return "-";
    }
  };
  const botStats = [];
  for (const name of bots(P)) {
    add("bot", name);
    let files = 0;
    let bytes = 0;
    for (const r of walk(join(P.botsRoot, name))) {
      files++;
      let size = -1;
      try {
        size = lstatSync(join(P.botsRoot, name, r)).size;
        bytes += size;
      } catch {}
      add("f", name, r, size);
    }
    botStats.push({ name, files, bytes });
  }
  for (const proj of list(P.agents)) {
    if (!proj.isDirectory()) continue;
    for (const f of list(join(P.agents, proj.name))) if (f.isFile() && f.name.endsWith(".json")) add("rec", proj.name, f.name, sig(join(P.agents, proj.name, f.name)));
  }
  for (const d of list(P.chats)) {
    if (!d.isDirectory()) continue;
    add("chat", d.name, sig(join(P.chats, d.name, "meta.json")), sig(join(P.chats, d.name, "log.jsonl")));
  }
  for (const f of ledgerFiles(P)) add("ledger", basename(f), sig(f));
  return { botStats, signature: h.digest("hex") };
}

/**
 * Builds index.sqlite from the files (tmp + rename). Deterministic: rows go in in a fixed order
 * and nothing time-dependent is stored, so the same files give the same bytes (C5). `botStats` is
 * the bots table from indexInputs, read before the chats and the ledger.
 */
async function buildIndex(P, botStats) {
  const { DatabaseSync } = await import("node:sqlite");
  const tmp = `${P.index}.tmp-${process.pid}`;
  rmSync(tmp, { force: true });
  mkdirSync(dirname(P.index), { recursive: true });
  const db = new DatabaseSync(tmp);
  const counts = { bots: 0, chats: 0, messages: 0, media: 0, usage: 0, bad: 0 };
  try {
    db.exec("PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF;");
    db.exec(SCHEMA);
    db.exec("BEGIN");
    db.prepare("INSERT INTO meta VALUES (?, ?)").run("index_version", String(INDEX_VERSION));
    db.prepare("INSERT INTO meta VALUES (?, ?)").run("format_version", String(FORMAT_VERSION));
    const botIns = db.prepare("INSERT INTO bots VALUES (?, ?, ?)");
    for (const b of botStats) {
      botIns.run(b.name, b.files, b.bytes);
      counts.bots++;
    }
    const chatIns = db.prepare("INSERT INTO chats VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const msgIns = db.prepare("INSERT INTO messages(chat, seq, kind, ts, text) VALUES (?, ?, ?, ?, ?)");
    const mediaIns = db.prepare("INSERT OR IGNORE INTO media VALUES (?, ?, ?)");
    for (const c of chats(P)) {
      const { rows, bad } = readJsonl(join(P.chats, c.id, "log.jsonl"));
      counts.bad += bad;
      let lastTs = null;
      let lastText = null;
      for (const r of rows) {
        if (typeof r.text === "string" && r.text) {
          msgIns.run(c.id, r.seq ?? null, r.kind ?? null, r.ts ?? null, r.text);
          counts.messages++;
          if (r.kind === "user" || r.kind === "assistant") lastText = r.text.slice(0, 200);
        }
        if (r.ts) lastTs = r.ts;
        for (const im of r.images ?? []) if (im?.id) mediaIns.run(im.id, c.id, "image");
        for (const f of r.files ?? []) if (f?.path) mediaIns.run(f.path, c.id, "upload");
      }
      chatIns.run(c.id, c.title, c.bot, c.engine, c.model, c.cwd, c.createdAt, c.archivedAt, c.sessionId, rows.length, lastTs, lastText);
      counts.chats++;
    }
    counts.media = Number(db.prepare("SELECT count(*) AS n FROM media").get().n);
    const useIns = db.prepare("INSERT INTO usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const u of ledgerRows(P)) {
      const n = (k) => (typeof u[k] === "number" && Number.isFinite(u[k]) ? u[k] : 0);
      useIns.run(u.id, u.ts ?? null, u.chat ?? null, u.bot ?? null, u.engine ?? null, u.model ?? null, u.role ?? null, n("input"), n("output"), n("cacheRead"), n("cacheWrite"), n("costUsd"));
      counts.usage++;
    }
    db.exec("COMMIT");
    db.exec("INSERT INTO messages(messages) VALUES('optimize')");
  } finally {
    db.close();
  }
  renameSync(tmp, P.index);
  return counts;
}

/**
 * Rebuilds index.sqlite from the files, and keeps rebuilding while they change under it. The
 * inputs are read (indexInputs) before the build and again after the rename; a file written in
 * between (a bot's memory, a chat line: the daemon and the bots run while a background reindex
 * does) changes the signature, so the index is built again. It ends when two reads agree
 * (`settled`), or after `maxRounds` builds, when the index is as of the last one; the next start
 * or `data reindex` catches up. Returns the counts of the last build.
 */
export async function reindexSettled(P, { maxRounds = 3 } = {}) {
  let before = indexInputs(P);
  for (let round = 1; ; round++) {
    const counts = await buildIndex(P, before.botStats);
    const after = indexInputs(P);
    if (after.signature === before.signature) return { counts, rounds: round, settled: true };
    if (round >= maxRounds) return { counts, rounds: round, settled: false };
    before = after;
  }
}

/** Rebuilds index.sqlite from the files (reindexSettled); returns the counts. */
export async function reindex(P) {
  return (await reindexSettled(P)).counts;
}

// ------------------------------------------------------------------ export

/** Bot files that hold credentials (left out unless --with-secrets). */
const SECRET_NAME = /^(\.credentials\.json|auth\.json|env\.sh|\.env|.*\.pem|.*\.key|id_[a-z0-9]+)$/i;
const SECRET_KEY = /"[^"]*(password|secret|token|api[_-]?key|private[_-]?key)[^"]*"\s*:/i;

/**
 * The files of an export: paths relative to DINOBOT_HOME (an archive extracts over it as it is).
 * Scope: all data, or one bot (its folder, its chats, their records, images and uploads).
 */
export function exportPlan(P, { bot = null, withSecrets = false } = {}) {
  const files = [];
  const skipped = [];
  const add = (abs) => {
    const rel = relative(P.root, abs);
    if (rel.startsWith("..")) return skipped.push({ path: abs, why: "outside the data root" });
    if (/\.tmp-\d+$/.test(rel)) return;
    files.push(rel);
  };
  const addTree = (dir, { filter = () => true } = {}) => {
    for (const r of walk(dir)) {
      const abs = join(dir, r);
      if (!withSecrets && r.split(sep).some((part) => SECRET_NAME.test(part))) {
        skipped.push({ path: relative(P.root, abs), why: "secret" });
        continue;
      }
      if (filter(r)) add(abs);
    }
  };
  if (realDir(P.botsRoot) !== realDir(P.bots) && relative(P.root, P.botsRoot).startsWith("..")) {
    throw new Error(`Bots are still in the old folder (${P.botsRoot}). Run \`dinobot data migrate\` first, so they are part of the data root.`);
  }
  // OptChat profiles go in as optchat/profiles/<name>/…, through a link to OPTCHAT_HOME in the stage.
  const optchat = [];
  const addProfile = (dir) => {
    for (const r of walk(dir)) {
      const rel = join("optchat", "profiles", basename(dir), r);
      if (!withSecrets && r.split(sep).some((part) => SECRET_NAME.test(part))) skipped.push({ path: rel, why: "secret" });
      else optchat.push(rel);
    }
  };
  const all = chats(P);
  const mine = bot ? all.filter((c) => c.bot === bot) : all;
  if (bot) {
    if (!bots(P).includes(bot)) throw new Error(`No bot called ${bot} (bots: ${bots(P).join(", ") || "none"}).`);
    addTree(join(P.bots, bot));
    // Claude Code keeps the bot's engine settings and transcripts beside the bots (.cc/<bot>).
    if (isDir(join(P.bots, ".cc", bot))) addTree(join(P.bots, ".cc", bot));
    const profile = optchatProfile(P, bot);
    if (profile) addProfile(profile);
    for (const f of piSessionsOfBot(P, bot)) add(f);
  } else {
    addTree(P.bots);
    for (const b of bots(P)) {
      const profile = optchatProfile(P, b);
      if (profile) addProfile(profile);
      for (const f of piSessionsOfBot(P, b)) add(f);
    }
    addTree(P.ledger);
    addTree(P.schedules);
    if (existsSync(P.config)) add(P.config);
    if (existsSync(P.daemonConfig)) {
      if (withSecrets || !SECRET_KEY.test(readFileSync(P.daemonConfig, "utf8"))) add(P.daemonConfig);
      else skipped.push({ path: relative(P.root, P.daemonConfig), why: "secret (has keys or tokens)" });
    }
  }
  const images = new Set();
  const uploads = new Set();
  for (const c of mine) {
    if (c.dir) addTree(c.dir);
    if (c.record) add(c.record);
    const m = chatMedia(P, c.id);
    m.images.forEach((i) => images.add(i));
    m.files.forEach((f) => uploads.add(f));
  }
  if (bot) {
    for (const f of imageFiles(P, images)) add(f);
    for (const f of uploads) if (existsSync(f) && !relative(P.uploads, f).startsWith("..")) add(f);
  } else {
    addTree(P.chatImages);
    addTree(P.uploads);
  }
  if (withSecrets) {
    if (existsSync(P.envFile)) add(P.envFile);
    addTree(P.secrets);
  }
  // One bot: its ledger lines, as usage-<yyyy-mm>.<bot>.jsonl (the month files hold every bot's).
  const ledger = new Map();
  if (bot) {
    const ids = new Set(mine.map((c) => c.id));
    for (const row of ledgerRows(P)) {
      if (row.bot !== bot && !ids.has(row.chat)) continue;
      const month = typeof row.ts === "string" && /^\d{4}-\d{2}/.test(row.ts) ? row.ts.slice(0, 7) : "0000-00";
      const rel = join(relative(P.root, P.ledger), `usage-${month}.${bot}.jsonl`);
      ledger.set(rel, `${ledger.get(rel) ?? ""}${JSON.stringify(row)}\n`);
    }
  }
  return { files: [...new Set(files)].sort(), skipped, chats: mine.length, ledger, optchat: [...new Set(optchat)].sort() };
}

/**
 * Writes one .tar.gz: README.md, export-manifest.json (every file with size and sha256) and the
 * files at their paths under DINOBOT_HOME. Returns the archive path and what went in.
 */
export function exportData(P, { bot = null, withSecrets = false, out = null, product = "dinobot", now = new Date() } = {}) {
  const plan = exportPlan(P, { bot, withSecrets });
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
  const file = resolve(out ?? join(P.exports, `${product}-export${bot ? `-${bot}` : ""}-${stamp}.tar.gz`));
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  mkdirSync(P.cache, { recursive: true, mode: 0o700 });
  const stage = mkdtempSync(join(P.cache, "export-"));
  try {
    const manifest = {
      v: FORMAT_VERSION,
      product,
      created: now.toISOString(),
      scope: bot ? { bot } : { all: true },
      withSecrets,
      files: [
        ...plan.files.map((rel) => {
          const abs = join(P.root, rel);
          const st = lstatSync(abs);
          return st.isSymbolicLink() ? { path: rel, link: readlinkSafe(abs) } : { path: rel, bytes: st.size, sha256: sha256File(abs) };
        }),
        ...[...plan.ledger].map(([rel, text]) => ({ path: rel, bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") })),
        ...plan.optchat.map((rel) => {
          const abs = join(P.optchatHome, relative("optchat", rel));
          const st = lstatSync(abs);
          return st.isSymbolicLink() ? { path: rel, link: readlinkSafe(abs) } : { path: rel, bytes: st.size, sha256: sha256File(abs) };
        }),
      ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
      skipped: plan.skipped.map((s) => ({ path: typeof s.path === "string" && s.path.startsWith("/") ? basename(s.path) : s.path, why: s.why })),
    };
    writeFileSync(join(stage, "export-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(join(stage, "README.md"), readmeText(product));
    for (const [rel, text] of plan.ledger) {
      mkdirSync(dirname(join(stage, rel)), { recursive: true });
      writeFileSync(join(stage, rel), text);
    }
    const staged = ["export-manifest.json", "README.md", ...plan.ledger.keys()];
    const optchatList = join(stage, ".optchat-files");
    if (plan.optchat.length) {
      symlinkSync(P.optchatHome, join(stage, "optchat"));
      writeFileSync(optchatList, plan.optchat.map((f) => `${f}\0`).join(""));
    }
    const listFile = join(stage, ".files");
    writeFileSync(listFile, plan.files.map((f) => `${f}\0`).join(""));
    // Two -C groups: the manifest, README and a bot's ledger lines from the stage, then the data from DINOBOT_HOME.
    const r = spawnSync("tar", ["-czf", file, "-C", stage, ...staged, ...(plan.optchat.length ? ["--null", "-T", optchatList] : []), "-C", P.root, "--null", "-T", listFile], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`tar failed: ${(r.stderr || r.error?.message || "").trim()}`);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  const bytes = statSync(file).size;
  return { file, bytes, files: plan.files.length + plan.ledger.size + plan.optchat.length, chats: plan.chats, skipped: plan.skipped.length };
}
const readlinkSafe = (p) => {
  try {
    return readlinkSync(p);
  } catch {
    return "";
  }
};

// ------------------------------------------------------------------ delete

/** Engine transcripts of a chat (by its engine session id): Claude Code projects and pi sessions. */
function transcripts(P, sessionId) {
  if (!sessionId || !/^[A-Za-z0-9._-]+$/.test(sessionId)) return [];
  const out = [];
  const cc = join(P.botsRoot, ".cc");
  for (const b of list(cc)) {
    const projects = join(cc, b.name, "claude-config", "projects");
    for (const k of list(projects)) {
      const f = join(projects, k.name, `${sessionId}.jsonl`);
      if (k.isDirectory() && lexists(f)) out.push(f);
      if (k.isDirectory() && isDir(join(projects, k.name, sessionId))) out.push(join(projects, k.name, sessionId));
    }
  }
  for (const r of walk(P.piSessions)) if (piFileOf(basename(r), sessionId)) out.push(join(P.piSessions, r));
  return out;
}

/**
 * What a delete would remove. Scope: { chat } | { bot } | { all: true }. Images and uploads go only
 * when no chat outside the scope refers to them.
 */
export function deletePlan(P, scope, env = process.env) {
  const all = chats(P);
  let mine;
  const paths = [];
  if (scope.all) mine = all;
  else if (scope.bot) {
    if (!bots(P).includes(scope.bot) && !all.some((c) => c.bot === scope.bot)) throw new Error(`No bot called ${scope.bot}.`);
    mine = all.filter((c) => c.bot === scope.bot);
    if (lexists(join(P.bots, scope.bot))) paths.push(join(P.bots, scope.bot));
    if (lexists(join(P.bots, ".cc", scope.bot))) paths.push(join(P.bots, ".cc", scope.bot));
    // Its OptChat profile too, unless another bot uses the same one.
    const profile = optchatProfile(P, scope.bot);
    if (profile && !bots(P).some((b) => b !== scope.bot && optchatProfile(P, b) === profile)) paths.push(profile);
    // pi and OptChat sessions started in its folder, with or without a daemon record (workers too).
    paths.push(...piSessionsOfBot(P, scope.bot));
  } else if (scope.chat) {
    mine = all.filter((c) => c.id === scope.chat);
    if (!mine.length) throw new Error(`No chat with id ${scope.chat}.`);
  } else throw new Error("Say what to delete: --chat ID, --bot NAME or --all.");
  const ids = new Set(mine.map((c) => c.id));
  const keepImages = new Set();
  const keepFiles = new Set();
  for (const c of all) {
    if (ids.has(c.id)) continue;
    const m = chatMedia(P, c.id);
    m.images.forEach((i) => keepImages.add(i));
    m.files.forEach((f) => keepFiles.add(f));
  }
  const images = new Set();
  const uploads = new Set();
  for (const c of mine) {
    if (c.dir) paths.push(c.dir);
    if (c.record) paths.push(c.record);
    paths.push(...transcripts(P, c.sessionId));
    const m = chatMedia(P, c.id);
    m.images.forEach((i) => !keepImages.has(i) && images.add(i));
    m.files.forEach((f) => !keepFiles.has(f) && !relative(P.uploads, f).startsWith("..") && uploads.add(f));
  }
  if (scope.all) {
    // Everything that is data, including what no chat refers to. Config, secrets and the app stay.
    for (const b of bots(P)) {
      const profile = optchatProfile(P, b);
      if (profile) paths.push(profile);
      paths.push(...piSessionsOfBot(P, b));
    }
    for (const p of [P.bots, P.chats, P.ledger, P.media, P.engines, P.agents, P.chatImages, P.uploads, P.schedules, P.index]) if (lexists(p)) paths.push(p);
    if (realDir(P.botsRoot) !== realDir(P.bots) && lexists(P.botsRoot)) paths.push(P.botsRoot);
  } else {
    paths.push(...imageFiles(P, images));
    for (const f of uploads) if (lexists(f)) paths.push(f);
  }
  const ledger = scope.all ? null : { chats: ids, bot: scope.bot ?? null };
  return { scope, chats: mine.map((c) => c.id), paths: [...new Set(paths)].sort(), ledger, media: images.size + uploads.size };
}

/** Removes a plan's ledger lines (tmp + rename per month file). Returns the number removed. */
function pruneLedger(P, { chats: ids, bot }) {
  let total = 0;
  for (const f of ledgerFiles(P)) {
    let removed = 0;
    const text = readFileSync(f, "utf8");
    const keep = [];
    for (const line of text.split("\n")) {
      if (!line) continue;
      let row = null;
      try {
        row = JSON.parse(line);
      } catch {}
      if (row && (ids.has(row.chat) || (bot && row.bot === bot))) removed++;
      else keep.push(line);
    }
    if (!removed) continue;
    total += removed;
    if (keep.length) writeAtomic(f, `${keep.join("\n")}\n`, 0o600);
    else rmSync(f, { force: true });
  }
  return total;
}

/** Erases a delete plan. The index is rebuilt afterwards so it has no rows for what went. */
export async function deleteData(P, scope, { env = process.env } = {}) {
  const plan = deletePlan(P, scope, env);
  let bytes = 0;
  for (const p of plan.paths) {
    try {
      bytes += isDir(p) && !lstatSync(p).isSymbolicLink() ? dirBytes(p) : lstatSync(p).size;
    } catch {}
    rmSync(p, { recursive: true, force: true });
  }
  const ledgerLines = plan.ledger ? pruneLedger(P, plan.ledger) : 0;
  if (scope.all) mkdirSync(P.bots, { recursive: true, mode: 0o700 }); // ~/bots (a link here) keeps resolving
  const index = await reindex(P);
  return { ...plan, bytes, ledgerLines, index };
}

// ------------------------------------------------------------------ summary (phone)

/** What the phone's "Your data" card shows. */
export function summary(P) {
  const c = chats(P);
  return {
    root: P.root,
    bots: bots(P),
    chats: c.length,
    bytes: { bots: dirBytes(P.botsRoot), chats: dirBytes(P.chats), media: dirBytes(P.chatImages) + dirBytes(P.uploads), ledger: dirBytes(P.ledger) },
    exports: list(P.exports)
      .filter((d) => d.isFile() && d.name.endsWith(".tar.gz"))
      .map((d) => ({ file: join(P.exports, d.name), name: d.name, bytes: statSync(join(P.exports, d.name)).size }))
      .reverse(),
  };
}

// ------------------------------------------------------------------ the command

/** The daemon's pid when it runs (paseo.pid and the process is alive). */
function daemonRunning(P) {
  try {
    const { pid } = JSON.parse(readFileSync(join(P.paseoHome, "paseo.pid"), "utf8"));
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

async function askLine(question, input = process.stdin, output = process.stdout) {
  const rl = createInterface({ input, output });
  try {
    return await new Promise((res) => rl.question(question, res));
  } finally {
    rl.close();
  }
}

export const DATA_USAGE = (product) => [
  `${product} data where                         where every kind of data lives, with sizes`,
  `${product} data export [--bot B] [--with-secrets] [--out FILE]   one .tar.gz of your data`,
  `${product} data delete --chat ID | --bot B | --all [--yes]   erase data (asks first; keeps config and secrets)`,
  `${product} data reindex                       rebuild index.sqlite from the files`,
  `${product} data migrate [--undo]              move bots into data/bots (the daemon does it at start)`,
];

/** `dinobot data where|export|delete|reindex`. */
export async function dataCommand(L, args, { env = process.env, print = (s) => process.stdout.write(`${s}\n`), product = "dinobot", ask = askLine } = {}) {
  const [, sub] = args._;
  const P = paths(env, L.root);
  switch (sub) {
    case "where":
      where(P).forEach((l) => print(l));
      return { ok: true };
    case "reindex": {
      // --background: the copy the daemon start leaves running (lib/cli.mjs, data migrate
      // --on-start). Low priority, so the daemon's own start goes first.
      if (args.background) {
        try {
          setPriority(10);
        } catch {}
      }
      writeReadme(P, product);
      const t0 = Date.now();
      const r = await reindexSettled(P);
      const n = r.counts;
      print(`index rebuilt: ${P.index} (${count(n.chats, "chat")}, ${count(n.messages, "message")}, ${count(n.bots, "bot")}, ${n.media} media, ${count(n.usage, "usage line")}${n.bad ? `, ${n.bad} unreadable lines skipped` : ""})${args.background ? ` in ${Date.now() - t0} ms` : ""}${r.settled ? "" : `; files still changing after ${count(r.rounds, "build")}, the next reindex catches up`}`);
      return { ok: true, counts: n, rounds: r.rounds, settled: r.settled };
    }
    case "export": {
      const bot = typeof args.bot === "string" ? args.bot : null;
      const r = exportData(P, { bot, withSecrets: Boolean(args["with-secrets"]), out: typeof args.out === "string" ? args.out : null, product });
      print(`exported ${count(r.files, "file")} (${count(r.chats, "chat")}) to ${r.file} (${human(r.bytes)})${r.skipped ? `; left out ${r.skipped} secret file${r.skipped === 1 ? "" : "s"} (--with-secrets includes them)` : ""}`);
      print(`restore by hand: ${product} stop && tar -xzf ${r.file} -C ${P.root} && ${product} data reindex && ${product} start`);
      return { ok: true, ...r };
    }
    case "delete": {
      const scope = args.all ? { all: true } : typeof args.bot === "string" ? { bot: args.bot } : typeof args.chat === "string" ? { chat: args.chat } : null;
      if (!scope) {
        print(`Say what to delete: ${product} data delete --chat ID | --bot NAME | --all`);
        return { ok: false };
      }
      if (daemonRunning(P)) {
        print(`The ${product} daemon is running and holds these chats open. Stop it first: ${product} stop && ${product} data delete … && ${product} start`);
        return { ok: false };
      }
      const plan = deletePlan(P, scope, env);
      const what = scope.all ? "ALL your bots, chats, usage, images and uploads" : scope.bot ? `the bot ${scope.bot}` : `the chat ${scope.chat}`;
      print(`This erases ${what}: ${count(plan.chats.length, "chat")}, ${count(plan.paths.length, "file or folder", "files and folders")}${plan.media ? `, ${plan.media} images and uploads no other chat uses` : ""}. It cannot be undone (\`${product} data export\` first keeps a copy).`);
      for (const p of plan.paths.slice(0, 20)) print(`  ${p}`);
      if (plan.paths.length > 20) print(`  … and ${plan.paths.length - 20} more`);
      const word = scope.all ? "DELETE" : scope.bot ?? scope.chat;
      if (!args.yes) {
        const answer = (await ask(`Type ${word} to erase it: `)).trim();
        if (answer !== word) {
          print("Nothing deleted.");
          return { ok: false };
        }
      }
      const r = await deleteData(P, scope, { env });
      print(`deleted ${count(r.chats.length, "chat")}, ${count(r.paths.length, "file or folder", "files and folders")} (${human(r.bytes)}), ${count(r.ledgerLines, "ledger line")}; index rebuilt`);
      return { ok: true, ...r };
    }
    default:
      DATA_USAGE(product).forEach((l) => print(l));
      return { ok: sub === undefined || sub === "help" };
  }
}
