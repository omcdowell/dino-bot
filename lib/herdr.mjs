// The separate herdr server for bot workers, and a portable stale-worker GC (a Node port of
// the dev host's herdr-gc-stale: no python3, works per session).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PRODUCT_ID, run, startProgram, withoutHerdrPaneVars } from "./util.mjs";

// ---------------------------------------------------------------- short sockets
// herdr 0.9 puts a named session's sockets in <config>/herdr/sessions/<name>/herdr{,-client}.sock
// (<config> = $XDG_CONFIG_HOME or ~/.config, on macOS too). A unix socket path must fit sun_path
// (108 bytes on Linux, 104 on macOS, including the NUL), so a HOME longer than ~56 characters
// broke `herdr server`. herdr honours HERDR_SOCKET_PATH and HERDR_CLIENT_SOCKET_PATH, so for long
// paths we point both at a short private directory; the ~/.<id>/bin/herdr wrapper sets them.
export const SUN_PATH_MAX = { linux: 108, darwin: 104 };
const LONGEST_SOCKET = "herdr-client.sock";

export function defaultHerdrSessionDir(home, session, env = process.env) {
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "herdr", "sessions", session);
}

/** Fits when the path plus its NUL is within sun_path (bytes, not characters). */
export function socketPathFits(path, os = process.platform) {
  return Buffer.byteLength(path) + 1 <= (SUN_PATH_MAX[os] ?? 104);
}

/**
 * Short socket directory for `session`, or null when herdr's own path fits (normal HOMEs keep
 * herdr's usual layout, so `herdr session attach` works as documented).
 * Candidates: $XDG_RUNTIME_DIR (Linux, per-user tmpfs), the per-user temp dir (macOS
 * DARWIN_USER_TEMP_DIR; not swept like /tmp), then /tmp/<id>-<uid>. `force` (tests) always
 * picks a short directory.
 */
export function herdrSocketDir({ home, session, env = process.env, os = process.platform, uid = process.getuid?.() ?? 0, darwinTemp, force = false }) {
  const def = join(defaultHerdrSessionDir(home, session, env), LONGEST_SOCKET);
  if (!force && socketPathFits(def, os)) return null;
  const leaf = `${PRODUCT_ID}-herdr-${session}`;
  const bases = [];
  if (os === "linux" && env.XDG_RUNTIME_DIR) bases.push(env.XDG_RUNTIME_DIR);
  if (os === "darwin") {
    let t = darwinTemp;
    if (t === undefined) {
      try {
        t = execFileSync("getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim();
      } catch {
        t = "";
      }
    }
    if (t) bases.push(t.replace(/\/$/, ""));
  }
  bases.push(join("/tmp", `${PRODUCT_ID}-${uid}`));
  for (const base of bases) {
    const dir = join(base, leaf);
    if (socketPathFits(join(dir, LONGEST_SOCKET), os)) return dir;
  }
  return join("/tmp", `${PRODUCT_ID}-${uid}-h`); // always fits
}

export function socketEnv(dir) {
  return dir ? { HERDR_SOCKET_PATH: join(dir, "herdr.sock"), HERDR_CLIENT_SOCKET_PATH: join(dir, "herdr-client.sock") } : {};
}

/**
 * ~/.<id>/bin/herdr. Without a short socket dir: a plain exec of the bundled herdr. With one:
 * for our session (HERDR_SESSION=<session> and no HERDR_SOCKET_PATH yet, or the socket already
 * ours) it sets both socket variables; `session list` is patched so the bots plugin, which reads
 * socket_path and running from it, sees the real socket.
 */
export function herdrWrapper({ realBin, node, listScript, session, socketDir }) {
  if (!socketDir) return `#!/bin/sh\nexec "${realBin}" "$@"\n`;
  const sock = join(socketDir, "herdr.sock");
  return `#!/bin/sh
# Short herdr sockets: the default path under this HOME is too long for a unix socket.
D="${socketDir}"
if { [ "\${HERDR_SESSION:-}" = "${session}" ] && [ -z "\${HERDR_SOCKET_PATH:-}" ]; } || [ "\${HERDR_SOCKET_PATH:-}" = "${sock}" ]; then
  if [ ! -d "$D" ]; then (umask 077; mkdir -p "$D") || exit 1; fi
  [ -O "$D" ] || { echo "herdr: $D is not owned by you; refusing" >&2; exit 1; }
  export HERDR_SOCKET_PATH="${sock}" HERDR_CLIENT_SOCKET_PATH="${join(socketDir, "herdr-client.sock")}"
  if [ "\${1:-}" = session ] && [ "\${2:-}" = list ]; then
    exec "${node}" "${listScript}" "${realBin}" "${session}" "$@"
  fi
fi
exec "${realBin}" "$@"
`;
}

// HERDR_SESSION must be set: the ~/.<id>/bin/herdr wrapper only applies the short-socket patch
// to `session list` for our session (without it the wizard never saw herdr running on the Mac).
export async function sessionInfo(herdrBin, session, env = { ...withoutHerdrPaneVars(process.env), HERDR_SESSION: session }) {
  const r = await run(herdrBin, ["session", "list", "--json"], { env, timeout: 5000 });
  if (r.code !== 0) return null;
  try {
    const parsed = JSON.parse(r.stdout);
    const list = parsed?.result?.sessions ?? parsed?.sessions ?? (Array.isArray(parsed) ? parsed : []);
    return list.find((s) => s.name === session) ?? null;
  } catch {
    return null;
  }
}

/**
 * The session's info when a server for it runs AND its API answers, else null. "running" in
 * `session list` can be stale; `agent list` answering is the real check.
 */
export async function sessionAnswers(herdrBin, session, { exec = run, base = process.env } = {}) {
  // herdrBin is our wrapper, so `session list` and the socket env already account for short sockets.
  const env0 = { ...withoutHerdrPaneVars(base), HERDR_SESSION: session };
  const r = await exec(herdrBin, ["session", "list", "--json"], { env: env0, timeout: 5000 });
  if (r.code !== 0) return null;
  let info = null;
  try {
    const parsed = JSON.parse(r.stdout);
    const list = parsed?.result?.sessions ?? parsed?.sessions ?? (Array.isArray(parsed) ? parsed : []);
    info = list.find((s) => s.name === session) ?? null;
  } catch {
    return null;
  }
  if (!info?.running) return null;
  const env = { ...env0, ...(info.socket_path ? { HERDR_SOCKET_PATH: info.socket_path } : {}) };
  const api = await exec(herdrBin, ["agent", "list"], { env, timeout: 3000 });
  return api.code === 0 ? info : null;
}

/** Waits until the session reports running (the service or detached process starts it). */
export async function waitForSession(herdrBin, session, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const info = await sessionAnswers(herdrBin, session);
    if (info) return info;
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

// ---------------------------------------------------------------- herdr-serve
/**
 * `dinobot herdr-serve --session S`: what dinobot-herdr.service (and the launchd agent) run, so the
 * service is the one owner of the workers' herdr server without fighting one that already runs.
 *
 * Before, the unit ran `herdr server` directly with Restart=always. When a healthy server already
 * held the session's socket (started by an older bots plugin on demand, by hand, or by a test
 * with the real HOME), `herdr server` exited 1 ("already running") every 5 s, forever (70,000+
 * restarts seen on the dev host). Now:
 *   - no server answers: start `herdr server` as our child and return its exit code (the service
 *     manager restarts us on a crash, as before);
 *   - one already answers (not ours): adopt it. Stay up and check it every `watchMs`; when it
 *     stops answering, start our own. It is never stopped or signalled by us.
 *   - ours exits non-zero because another server won a start race: adopt that one instead.
 * `deps` (tests): answers(), startServer() -> {exited: Promise<code>, stop()}, sleep(ms), log(line),
 * stopping() -> true once SIGTERM/SIGINT arrived.
 */
export async function serveHerdr({ session, watchMs = 10_000, answers, startServer, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {}, stopping = () => false }) {
  for (;;) {
    if (stopping()) return 0;
    const found = await answers();
    if (found) {
      log(`herdr-serve: a herdr server for session ${session} already answers (${found.socket_path ?? "socket unknown"}); adopting it, not starting a second one`);
      while (!stopping() && (await answers())) await sleep(watchMs);
      if (stopping()) return 0;
      log(`herdr-serve: the adopted server for session ${session} stopped answering; starting our own`);
      continue;
    }
    const child = startServer();
    const code = await child.exited;
    if (stopping()) return 0;
    // Lost a start race (another starter got the socket first): adopt the winner.
    if (code !== 0 && (await answers())) continue;
    log(`herdr-serve: herdr server for session ${session} exited with ${code}`);
    return code;
  }
}

/** Real deps for serveHerdr: the server is our child (stdio inherited: journal / launchd log). */
export function herdrServeDeps(herdrBin, session, base = process.env) {
  let child = null;
  let stop = false;
  const onSignal = (sig) => {
    stop = true;
    if (child && child.exitCode === null) child.kill(sig);
    else process.exit(0); // adopting (or between checks): nothing of ours to stop
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  return {
    answers: () => sessionAnswers(herdrBin, session, { base }),
    startServer: () => {
      child = startProgram(herdrBin, ["server"], { env: { ...withoutHerdrPaneVars(base), HERDR_SESSION: session }, stdio: "inherit" });
      const exited = new Promise((resolve) => {
        child.on("error", (e) => {
          console.error(`herdr-serve: ${e.message}`);
          resolve(127);
        });
        child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
      });
      return { exited };
    },
    stopping: () => stop,
    log: (line) => console.error(line),
  };
}

// ---------------------------------------------------------------- stale-worker GC
// `dinobot herdr-gc --session S [--apply] [--ttl-hours H]` (the dinobot-herdr-gc@S timer).
//
// A pane's age comes from, in order:
//   1. the bots plugin's launch registry ($XDG_STATE_HOME/bot-dm/launches.jsonl, written by
//      launch.sh through `bot-worker add`; plugins/bots/server/workers.ts): the latest launch
//      on that pane id, its `done` record (or endedAt/doneAt) if any, else its since/ts. Only
//      when the pane still carries the worker's name (herdr agent name, tab or pane label):
//      herdr reuses pane ids, so an id alone could match a pane someone opened since;
//   2. a legacy pi worker name ending in -<10-digit epoch>;
//   3. the mtime of the agent's session file (pi reports a path).
// Claude Code, agy and codex workers have no epoch and no session path, so (1) is what ages them.
// Panes come from `herdr pane list` as well as `agent list`: a worker that exited back to its
// shell drops out of `agent list` but its tab stays open.
// Never closed: a working pane, a focused pane, a pane with no age (manual panes: not in the
// registry under that name). Only panes are closed: herdr 0.9 closes a tab with its last pane
// and a workspace with its last tab, so a shared workspace keeps its other tabs.

const EPOCH_RE = /-(\d{10})$/;

/** The herdr session name for "the user's own herdr" (`herdr.session: null` in the bots settings). */
export const DEFAULT_HERDR_SESSION = "default";

/** null, "" and "default" all mean herdr's default session. */
export function normalizeSession(session) {
  return typeof session === "string" && session.trim() ? session.trim() : DEFAULT_HERDR_SESSION;
}

/**
 * The session workers launch into per the bots plugin's .settings.json: `herdr.session` (a name),
 * null -> "default", missing / unreadable -> null (caller falls back to HERDR_SESSION).
 */
export function botsSettingsSession(settingsPath) {
  try {
    const s = JSON.parse(readFileSync(settingsPath, "utf8"));
    if (!s?.herdr || typeof s.herdr !== "object" || !("session" in s.herdr)) return null;
    return s.herdr.session === null ? DEFAULT_HERDR_SESSION : typeof s.herdr.session === "string" && s.herdr.session ? s.herdr.session : null;
  } catch {
    return null;
  }
}

export function defaultRegistryPath(env = process.env, home = homedir()) {
  return join(env.XDG_STATE_HOME || join(home, ".local", "state"), "bot-dm", "launches.jsonl");
}

const secs = (iso) => {
  const t = typeof iso === "string" ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
};

/**
 * Launch registry lines -> Map<pane id, {worker, startSec, endSec|null}>: the latest launch per
 * pane wins; a later `done` record for that worker sets endSec. Bad lines are skipped.
 */
export function launchIndex(lines) {
  const byPane = new Map();
  const byWorker = new Map();
  for (const line of lines) {
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (!r || r.v !== 1 || typeof r.worker !== "string" || !r.worker) continue;
    if (r.type === "launch") {
      const ts = secs(r.ts);
      const since = secs(r.since);
      const startSec = since !== null && (ts === null || since <= ts) ? since : ts;
      if (startSec === null) continue;
      const endSec = secs(r.endedAt) ?? secs(r.doneAt);
      const entry = { worker: r.worker, startSec, endSec };
      if (typeof r.pane === "string" && r.pane) byPane.set(r.pane, entry);
      byWorker.set(r.worker, entry);
    } else if (r.type === "done") {
      const entry = byWorker.get(r.worker);
      const ts = secs(r.ts);
      if (entry && ts !== null && ts >= entry.startSec) entry.endSec = ts;
    }
  }
  return byPane;
}

export function readLaunchIndex(path) {
  try {
    return launchIndex(readFileSync(path, "utf8").split("\n").filter(Boolean));
  } catch {
    return new Map();
  }
}

/**
 * One row per pane: `pane list` merged with `agent list` (name, agent_session) and the tab label.
 * Without a pane list (older herdr) the agents alone.
 */
export function mergePanes(agents = [], panes = null, tabs = []) {
  const tabLabel = new Map(tabs.map((t) => [t.tab_id, t.label]));
  const byPane = new Map();
  for (const p of panes ?? []) byPane.set(p.pane_id, { ...p });
  for (const a of agents) byPane.set(a.pane_id, { ...(byPane.get(a.pane_id) ?? {}), ...a });
  return [...byPane.values()].map((p) => ({ ...p, tab_label: p.tab_label ?? tabLabel.get(p.tab_id) ?? null }));
}

function paneAge(p, { nowSec, launches }) {
  const entry = launches?.get(p.pane_id);
  if (entry && [p.name, p.tab_label, p.label].includes(entry.worker)) {
    return { age: nowSec - (entry.endSec ?? entry.startSec), source: entry.endSec != null ? "registry_done" : "registry_launch", worker: entry.worker };
  }
  const m = EPOCH_RE.exec(p.name ?? "");
  if (m) return { age: nowSec - Number(m[1]), source: "name_epoch" };
  const sess = p.agent_session?.value;
  if (typeof sess === "string" && sess.startsWith("/") && existsSync(sess)) return { age: nowSec - Math.floor(statSync(sess).mtimeMs / 1000), source: "session_mtime" };
  return null;
}

/**
 * Decide what to close: pure apart from the session-file stat, so it is unit-tested.
 * `panes`: rows from mergePanes (or plain `agent list` agents). `launches`: launchIndex().
 */
export function planGc(panes, { nowSec, ttlSec, launches = new Map() }) {
  const close = [];
  const keep = [];
  for (const p of panes) {
    const row = { name: p.name ?? p.tab_label ?? p.label ?? "", status: p.agent_status ?? "", pane_id: p.pane_id, tab_id: p.tab_id, workspace_id: p.workspace_id };
    const aged = paneAge(p, { nowSec, launches });
    if (aged) {
      row.age_hours = Math.round(aged.age / 36) / 100;
      row.age_source = aged.source;
      if (aged.worker) row.worker = aged.worker;
    }
    if (p.agent_status === "working") keep.push({ ...row, action: "skip_working" });
    else if (p.focused === true) keep.push({ ...row, action: "skip_focused" });
    else if (!aged) keep.push({ ...row, action: "skip_no_age" });
    else if (aged.age < ttlSec) keep.push({ ...row, action: "keep_young" });
    else close.push({ ...row, action: "close" });
  }
  return { close, keep };
}

/**
 * Env for a herdr command aimed at `session`: pane vars stripped, HERDR_SESSION set and
 * HERDR_SOCKET_PATH from `session list`. herdr 0.9 takes HERDR_SESSION=default for its default
 * session (socket <config>/herdr/herdr.sock); an empty HERDR_SESSION is an error, so null/"" map
 * to "default". `exec` for tests.
 */
export async function sessionEnv(herdrBin, session, { exec = run, base = process.env } = {}) {
  const env = { ...withoutHerdrPaneVars(base), HERDR_SESSION: normalizeSession(session) };
  const r = await exec(herdrBin, ["session", "list", "--json"], { env, timeout: 5000 });
  if (r.code === 0) {
    try {
      const parsed = JSON.parse(r.stdout);
      const list = parsed?.result?.sessions ?? parsed?.sessions ?? (Array.isArray(parsed) ? parsed : []);
      const info = list.find((s) => s.name === env.HERDR_SESSION) ?? (env.HERDR_SESSION === DEFAULT_HERDR_SESSION ? list.find((s) => s.default === true) : null);
      if (info?.socket_path) env.HERDR_SOCKET_PATH = info.socket_path;
    } catch {}
  }
  return env;
}

export async function herdrGc({ herdrBin, session, apply = false, ttlHours = 48, logDir, registryPath = defaultRegistryPath(), exec = run, base = process.env, nowSec = Math.floor(Date.now() / 1000) }) {
  session = normalizeSession(session);
  const env = await sessionEnv(herdrBin, session, { exec, base });
  const listJson = async (args, key) => {
    const r = await exec(herdrBin, args, { env, timeout: 10_000 });
    if (r.code !== 0) return null;
    try {
      return JSON.parse(r.stdout)?.result?.[key] ?? null;
    } catch {
      return null;
    }
  };
  const agents = await listJson(["agent", "list"], "agents");
  if (!agents) return { ok: false, error: `herdr session ${session} not running` };
  const panes = await listJson(["pane", "list"], "panes");
  const tabs = (await listJson(["tab", "list"], "tabs")) ?? [];
  const rows = mergePanes(agents, panes, tabs);
  const plan = planGc(rows, { nowSec, ttlSec: ttlHours * 3600, launches: readLaunchIndex(registryPath) });
  if (apply) {
    for (const row of plan.close) {
      // Closing a tab's last pane closes the tab (and an emptied workspace): never `workspace close`.
      const r = await exec(herdrBin, ["pane", "close", row.pane_id], { env });
      row.result = r.code === 0 ? "closed" : `fail: ${String(r.stderr ?? "").trim().slice(0, 200)}`;
    }
  }
  const report = { stamp: new Date(nowSec * 1000).toISOString(), session, apply, ttl_hours: ttlHours, agents: agents.length, panes: rows.length, ...plan };
  if (logDir) {
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, `herdr-gc-${session}.json`), JSON.stringify(report, null, 2) + "\n");
  }
  return { ok: true, report };
}
