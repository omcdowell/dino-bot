/**
 * A Claude Code bot's TUI in the bots' herdr session (herdr agent `cc-<bot>`), started by ../../claude-code/start-bot.sh,
 * which uses the cc workers' launch-cc.sh: one launch path for workers and bots.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, chmodSync, renameSync, mkdirSync } from "node:fs";
import { basename, delimiter, dirname, join, relative } from "node:path";
import { configuredPluginDir, installedPluginDir } from "../plugin-dir";
import type { CcDelivery } from "./deliver";

/**
 * The Claude Code mods and start-bot.sh: PASEO_BOTS_CC_DIR; else claude-code/ in the bots plugin's folder as Paseo's
 * config names it (`plugins.bots.path` in $PASEO_HOME/config.json: a source checkout as well as an install); else the
 * installed plugin's (~/.dinobot/app/bots/claude-code).
 */
export function ccModsDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PASEO_BOTS_CC_DIR) return env.PASEO_BOTS_CC_DIR;
  const path = configuredPluginDir(env);
  try {
    if (path && statSync(join(path, "claude-code", "start-bot.sh")).isFile()) return join(path, "claude-code");
  } catch {}
  return join(installedPluginDir(env), "claude-code");
}

/**
 * A fingerprint of the bot code a TUI loads when it starts and keeps until it ends: everything in claude-code/ (the
 * mods, the restart guard, start-bot.sh) and the workers' launch-cc.sh it sources. An update (or a rollback, a new
 * checkout) that changes any of it changes the stamp. Contents, not times: an unpack with new mtimes alone is no change.
 */
export function tuiCodeStamp(script: string): string {
  const mods = dirname(script);
  const files: string[] = [];
  const walk = (dir: string) => {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      // Claude Code (2.1.354) writes its type files into each plugin folder it loads: not our code.
      if (name === "node_modules" || name === "tsconfig.json" || (name === "types" && basename(dir) === ".claude-plugin")) continue;
      const p = join(dir, name);
      try {
        if (statSync(p).isDirectory()) walk(p);
        else files.push(p);
      } catch {}
    }
  };
  walk(mods);
  files.push(join(mods, "..", "skills", "workers", "launch-cc.sh"));
  const h = createHash("sha256");
  for (const f of files) {
    let data: Buffer;
    try {
      data = readFileSync(f);
    } catch {
      continue;
    }
    h.update(`${relative(mods, f)}\0${data.length}\0`).update(data);
  }
  return h.digest("hex").slice(0, 16);
}

/**
 * stateDir/tui.json: which pane runs the bot's TUI, the code stamp it started with and its session transcript (from
 * start-bot.sh: herdr reports no transcript for Claude Code, and the engine looks there before typing again).
 */
type TuiStamp = { pane: string; code: string; at?: string; session?: string };
const STAMP = "tui.json";
/** herdr's states of a TUI with no turn running: a TUI on older code is restarted only in these. */
const RESTARTABLE = new Set(["idle", "done"]);

export interface CcLaunchDeps {
  /** Env for herdr CLI calls (server/herdr-instance.ts herdrEnv). */
  herdrEnv: () => NodeJS.ProcessEnv;
  herdrBin?: string;
  /** claude-code/start-bot.sh */
  script: string;
  run?: (bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<{ code: number; stdout: string; stderr: string }>;
  /**
   * The view-cache shim (view-cache.ts ViewCacheShim): a bot whose proxy asks for it (`viewCache`) goes through it.
   * `route` gives the shim's URL for a proxy, or null (no shim: the bot goes to its proxy directly).
   */
  viewCache?: { route(upstream: string): Promise<string | null> };
}

function runFile(bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(bin, args, { env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** The `claude` binary: DINOBOT_CLAUDE_BIN, PATH, or the usual install places (lib/engines.mjs findClaude). */
export function findClaude(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.DINOBOT_CLAUDE_BIN) return env.DINOBOT_CLAUDE_BIN;
  const home = env.HOME ?? "";
  const dirs = [...String(env.PATH ?? "").split(delimiter), join(home, ".local", "bin"), join(home, ".claude", "local"), "/opt/homebrew/bin", "/usr/local/bin"];
  for (const d of dirs) {
    if (!d) continue;
    try {
      if (statSync(join(d, "claude")).isFile()) return join(d, "claude");
    } catch {}
  }
  return null;
}

const DROP = /^(ANTHROPIC_|PASEO_HOST$|CLAUDE_CONFIG_DIR$|CLAUDE_CODE_USE_|HERDR_(PANE|TAB|WORKSPACE|CLIENT)_|HERDR_ENV$|PWD$|OLDPWD$|SHLVL$|_$)/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** An Anthropic API proxy for a bot's Claude Code (one that holds the login itself), chosen by the owner. */
export interface CcProxy {
  baseUrl: string;
  authToken: string;
  /** Cache marks inside the OptChat view (view-cache.ts): `cc.viewCache: true`, else DINOBOT_CC_VIEW_CACHE=1. Off by default. */
  viewCache?: boolean;
}

/**
 * The proxy a bot's TUI goes through, if any (opt-in; none by default, so the TUI runs on the Claude Code login):
 * `cc.baseUrl` (and `cc.authToken`) in the bot's .bot.json, else DINOBOT_CC_BASE_URL (and DINOBOT_CC_AUTH_TOKEN)
 * from the daemon's env. The token defaults to "proxy", as for cc workers (CC_WORKER_AUTH_TOKEN). `cc.viewCache`
 * (true/false), else DINOBOT_CC_VIEW_CACHE=1, sends it through the view-cache shim (view-cache.ts).
 */
export function ccProxyFor(cwd: string, env: Record<string, string | undefined> = process.env): CcProxy | null {
  let cc: { baseUrl?: unknown; authToken?: unknown; viewCache?: unknown } = {};
  if (cwd)
    try {
      const meta = JSON.parse(readFileSync(join(cwd, ".bot.json"), "utf8")) as { cc?: unknown };
      if (meta.cc && typeof meta.cc === "object") cc = meta.cc as typeof cc;
    } catch {}
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : "");
  const baseUrl = str(cc.baseUrl) || str(env.DINOBOT_CC_BASE_URL);
  if (!/^https?:\/\/\S+$/.test(baseUrl)) return null;
  const viewCache = typeof cc.viewCache === "boolean" ? cc.viewCache : env.DINOBOT_CC_VIEW_CACHE === "1";
  return { baseUrl, authToken: str(cc.authToken) || str(env.DINOBOT_CC_AUTH_TOKEN) || "proxy", ...(viewCache ? { viewCache } : {}) };
}

/**
 * The bot's env for its Claude Code: what a pi bot gets from the daemon, less any Claude API route. With a proxy
 * (ccProxyFor), only that route goes back in: ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN. PASEO_HOST goes: with
 * PASEO_HOME set the Paseo CLI (bot-dm) refuses to pick one, and Paseo's own agents get no PASEO_HOST either
 * (daemonLaunchEnvironment). One list for both runtimes: the TUI's pane (envScript) and the SDK's process (sdk-runtime.ts).
 */
export function botEnv(env: Record<string, string | undefined>, proxy: CcProxy | null = null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env).sort(([a], [b]) => a.localeCompare(b))) {
    if (v === undefined || !NAME.test(k) || DROP.test(k)) continue;
    out[k] = v;
  }
  if (proxy) Object.assign(out, { ANTHROPIC_BASE_URL: proxy.baseUrl, ANTHROPIC_AUTH_TOKEN: proxy.authToken });
  return out;
}

/**
 * botEnv as a shell file for the TUI's pane (0600). `unset PASEO_HOST` first: the pane's shell may have set it (~/.bashrc).
 */
export function envScript(env: Record<string, string | undefined>, proxy: CcProxy | null = null): string {
  const lines = ["# Written by the DinoBot bots plugin for this bot's Claude Code pane.", "unset PASEO_HOST"];
  for (const [k, v] of Object.entries(botEnv(env, proxy))) lines.push(`export ${k}=${quote(v)}`);
  return lines.join("\n") + "\n";
}

/** Which runtime runs a bot's Claude Code: the interactive TUI in herdr, or the daemon's Claude Agent SDK session. */
export type CcRuntime = "sdk" | "tui";

/**
 * The bot's runtime: `cc.runtime` in its .bot.json ("sdk" or "tui"), else DINOBOT_CC_RUNTIME from the daemon's env, else
 * "sdk" (the default for every install). Rollback: DINOBOT_CC_RUNTIME=tui (or cc.runtime per bot) and a
 * daemon restart.
 */
export function ccRuntimeFor(cwd: string, env: Record<string, string | undefined> = process.env): CcRuntime {
  const pick = (v: unknown): CcRuntime | null => (v === "sdk" || v === "tui" ? v : typeof v === "string" && /^\s*(sdk|tui)\s*$/i.test(v) ? (v.trim().toLowerCase() as CcRuntime) : null);
  if (cwd)
    try {
      const meta = JSON.parse(readFileSync(join(cwd, ".bot.json"), "utf8")) as { cc?: { runtime?: unknown } };
      const own = pick(meta.cc?.runtime);
      if (own) return own;
    } catch {}
  return pick(env.DINOBOT_CC_RUNTIME) ?? "sdk";
}

/** How a bot's Claude Code reaches Anthropic: its proxy (through the view-cache shim when asked), and its config folder. */
export interface CcRoute {
  proxy: CcProxy | null;
  /** CLAUDE_CONFIG_DIR: the bot's own (stateDir/claude-config) through a proxy, else DINOBOT_CLAUDE_CONFIG_DIR; undefined: Claude Code's default. */
  configDir: string | undefined;
}

/** The same route for both runtimes (ccProxyFor, the view-cache shim, the config folder). */
export async function ccRoute(bot: string, opts: { cwd: string; stateDir: string; env: Record<string, string | undefined>; note?: (text: string) => void }, viewCache?: CcLaunchDeps["viewCache"]): Promise<CcRoute> {
  let proxy = ccProxyFor(opts.cwd, opts.env);
  // View cache marks: the shim in front of the proxy, when it listens; else the proxy itself.
  if (proxy?.viewCache && viewCache) {
    const via = await viewCache.route(proxy.baseUrl).catch(() => null);
    if (via) proxy = { ...proxy, baseUrl: via };
    else opts.note?.(`cc ${bot}: view cache shim unavailable; going to the proxy directly`);
  }
  // Through a proxy Claude Code needs no Claude login: its own config folder (settings, sessions; no login in it), so
  // a plan login can never be preferred over the proxy.
  return { proxy, configDir: proxy ? join(opts.stateDir, "claude-config") : opts.env.DINOBOT_CLAUDE_CONFIG_DIR };
}

export interface CcEnsureOpts {
  cwd: string;
  stateDir: string;
  env: Record<string, string | undefined>;
  model?: string;
  effort?: string;
  /**
   * Whether the engine has nothing unfinished in the TUI (engine.ts quiet()). A TUI on older bot code is restarted
   * only when this and herdr both say so; without it, never.
   */
  quiet?: () => boolean;
  /** Told when a TUI on older bot code is restarted, or kept for now (busy). */
  note?: (text: string) => void;
  /** The bot's system prompt (engine.ts systemPrompt): the SDK runtime gives it at start (the TUI's view mod asks /prompt). */
  systemPrompt?: () => string;
}

export class CcLauncher {
  private readonly run;
  private readonly starting = new Map<string, Promise<void>>();
  /** Bots whose TUI is being closed and started again: delivery waits (state "restarting", prompt held). */
  private readonly restarting = new Map<string, { done: Promise<void>; release: () => void }>();
  /** Bots with a `herdr agent prompt` under way: a restart waits for it. */
  private readonly typing = new Map<string, Promise<unknown>>();
  /** Each bot's state folder (from ensure): its tui.json names the TUI's transcript. */
  private readonly stateDirs = new Map<string, string>();
  private codeStamp: string | null = null;
  private stamp(): string {
    // Computed once per daemon: the files are read from disk, so a daemon that outlives an update still sees the change
    // only on its next start; an update always restarts the daemon (lib/update.mjs).
    return (this.codeStamp ??= tuiCodeStamp(this.deps.script));
  }
  constructor(private readonly deps: CcLaunchDeps) {
    this.run = deps.run ?? runFile;
  }
  private herdr(args: string[], timeoutMs = 15_000) {
    return this.run(this.deps.herdrBin ?? "herdr", args, this.deps.herdrEnv(), timeoutMs);
  }

  async running(bot: string): Promise<boolean> {
    const r = await this.herdr(["agent", "get", `cc-${bot}`]);
    return r.code === 0;
  }

  /**
   * A running TUI started from other bot code than this daemon's (an update, a rollback; or no stamp: started before
   * stamps): closed, so a fresh one starts on the current code, but only when no turn can be cut off: herdr says idle
   * or done and the engine is quiet. Delivery waits meanwhile. -> true when it was closed (start a new one).
   */
  private async restartIfStale(bot: string, opts: CcEnsureOpts): Promise<boolean> {
    const r = await this.herdr(["agent", "get", `cc-${bot}`]);
    let a: { pane_id?: unknown; tab_id?: unknown; agent_status?: unknown } | undefined;
    try {
      a = (JSON.parse(r.stdout) as { result?: { agent?: typeof a } }).result?.agent;
    } catch {}
    if (r.code !== 0 || !a) return false;
    let stamp: Partial<TuiStamp> = {};
    try {
      stamp = JSON.parse(readFileSync(join(opts.stateDir, STAMP), "utf8")) as TuiStamp;
    } catch {}
    const code = this.stamp();
    if (stamp.code === code && stamp.pane === a.pane_id) return false;
    const why = stamp.code ? "older bot code" : "bot code from before stamps";
    if (!RESTARTABLE.has(String(a.agent_status)) || !opts.quiet?.() || typeof a.tab_id !== "string") {
      opts.note?.(`cc ${bot}: its Claude Code TUI runs ${why}; kept until it is idle (herdr: ${String(a.agent_status)})`);
      return false;
    }
    this.shut(bot);
    try {
      // A prompt typed meanwhile finishes first; then both must still be quiet.
      await this.typing.get(bot)?.catch(() => {});
      const again = await this.herdr(["agent", "get", `cc-${bot}`]);
      let st = "";
      try {
        st = String((JSON.parse(again.stdout) as { result?: { agent?: { agent_status?: unknown } } }).result?.agent?.agent_status ?? "");
      } catch {}
      if (!RESTARTABLE.has(st) || !opts.quiet?.()) {
        opts.note?.(`cc ${bot}: its Claude Code TUI runs ${why}; kept until it is idle (a turn started)`);
        this.open(bot);
        return false;
      }
      const closed = await this.herdr(["tab", "close", a.tab_id]);
      if (closed.code !== 0) {
        opts.note?.(`cc ${bot}: could not close its Claude Code TUI on ${why} (herdr tab close: exit ${closed.code})`);
        this.open(bot);
        return false;
      }
      // start-bot.sh starts nothing while herdr still lists the agent: wait until it is gone (a few seconds at most).
      for (let i = 0; i < 25 && (await this.running(bot)); i++) await new Promise((res) => setTimeout(res, 200));
      opts.note?.(`cc ${bot}: its Claude Code TUI ran ${why}; closed, a fresh one starts`);
      return true; // delivery stays held until the new TUI is started (ensure opens it)
    } catch (error) {
      this.open(bot);
      throw error;
    }
  }

  /**
   * The bot moved to the SDK runtime (runtime.ts): its TUI, if one runs, is closed once no turn can be cut off (herdr
   * idle or done, the engine quiet). -> true when no TUI runs now; false while a busy one is kept (asked again later).
   */
  async retire(bot: string, opts: CcEnsureOpts): Promise<boolean> {
    return this.closeIdle(bot, opts, {
      busy: (st) => `cc ${bot}: moving to the SDK runtime; its Claude Code TUI is kept until it is idle (herdr: ${st})`,
      failed: (code) => `cc ${bot}: could not close its Claude Code TUI for the SDK runtime (herdr tab close: exit ${code})`,
      closed: `cc ${bot}: its Claude Code TUI was closed; the SDK runtime runs it now`,
    });
  }

  /**
   * Idle-stop (engine/idle.ts): the bot's TUI is closed when it is idle, as `retire` does, with nothing said while it
   * is busy (asked again later). Its next ensure starts a fresh TUI, whose /hello takes the inbox back (MemoryHost
   * restarted) and whose first turn gets the memory's view. -> true when no TUI runs now.
   */
  async parkTab(bot: string, opts: CcEnsureOpts): Promise<boolean> {
    if (this.starting.has(bot) || this.restarting.has(bot) || this.typing.has(bot)) return false;
    return this.closeIdle(bot, opts, {
      failed: (code) => `cc ${bot}: could not stop its idle Claude Code TUI (herdr tab close: exit ${code})`,
      closed: `cc ${bot}: idle; its Claude Code TUI was closed until the next message`,
    });
  }

  private async closeIdle(bot: string, opts: CcEnsureOpts, say: { busy?: (status: string) => string; failed: (code: number) => string; closed: string }): Promise<boolean> {
    const r = await this.herdr(["agent", "get", `cc-${bot}`]);
    let a: { tab_id?: unknown; agent_status?: unknown } | undefined;
    try {
      a = (JSON.parse(r.stdout) as { result?: { agent?: typeof a } }).result?.agent;
    } catch {}
    if (r.code !== 0 || !a) return true;
    if (!RESTARTABLE.has(String(a.agent_status)) || !opts.quiet?.() || typeof a.tab_id !== "string") {
      if (say.busy) opts.note?.(say.busy(String(a.agent_status)));
      return false;
    }
    await this.typing.get(bot)?.catch(() => {});
    const closed = await this.herdr(["tab", "close", a.tab_id]);
    if (closed.code !== 0) {
      opts.note?.(say.failed(closed.code));
      return false;
    }
    for (let i = 0; i < 25 && (await this.running(bot)); i++) await new Promise((res) => setTimeout(res, 200));
    opts.note?.(say.closed);
    return !(await this.running(bot));
  }

  /** Holds delivery to the bot's TUI (a restart). */
  private shut(bot: string) {
    let release!: () => void;
    const done = new Promise<void>((res) => (release = res));
    this.restarting.set(bot, { done, release });
  }
  /** Lets delivery go on. */
  private open(bot: string) {
    const gate = this.restarting.get(bot);
    this.restarting.delete(bot);
    gate?.release();
  }

  /**
   * Starts the TUI unless it runs (one start per bot at a time); a running TUI on older bot code is started again
   * when idle (restartIfStale). Each start records its pane and code stamp in stateDir/tui.json.
   */
  ensure(bot: string, opts: CcEnsureOpts): Promise<void> {
    this.stateDirs.set(bot, opts.stateDir);
    const pending = this.starting.get(bot);
    if (pending) return pending;
    let reopened = false;
    const work = (async () => {
      if (await this.running(bot)) {
        if (!(await this.restartIfStale(bot, opts))) return;
        reopened = true;
      }
      const claude = findClaude(opts.env as NodeJS.ProcessEnv) ?? findClaude();
      if (!claude) throw new Error("Claude Code is not installed on this computer (claude.com/download), so this bot cannot start.");
      mkdirSync(opts.stateDir, { recursive: true, mode: 0o700 });
      const file = join(opts.stateDir, "env.sh");
      const env: Record<string, string | undefined> = { ...opts.env, OPTCHAT_ENGINE_FILE: join(opts.stateDir, "engine.json"), OPTCHAT_MOD_LOG: join(opts.stateDir, "mod.jsonl") };
      env.PATH = [dirname(claude), env.PATH ?? process.env.PATH ?? ""].filter(Boolean).join(delimiter);
      const { proxy, configDir } = await ccRoute(bot, opts, this.deps.viewCache);
      writeFileSync(`${file}.tmp`, envScript(env, proxy), { mode: 0o600 });
      chmodSync(`${file}.tmp`, 0o600);
      renameSync(`${file}.tmp`, file);
      const r = await this.run(
        "sh",
        [this.deps.script],
        {
          ...this.deps.herdrEnv(),
          PATH: env.PATH,
          BOT: bot,
          CWD: opts.cwd,
          CCDIR: opts.stateDir,
          CLAUDE_DIR: dirname(claude),
          ...(configDir ? { DINOBOT_CLAUDE_CONFIG_DIR: configDir } : {}),
          ...(proxy ? { CC_PROXY: "1" } : {}),
          ...(opts.model ? { CC_WORKER_MODEL: opts.model } : {}),
          ...(opts.effort ? { CC_WORKER_EFFORT: opts.effort } : {}),
        },
        120_000,
      );
      if (r.code !== 0) throw new Error(`The bot's Claude Code did not start: ${(r.stderr || r.stdout).trim().split("\n").pop() ?? `exit ${r.code}`}`);
      // Which pane runs it, on which code (restartIfStale reads it). {"running":true}: another start won; no stamp.
      let pane: unknown;
      let session: unknown;
      try {
        ({ pane, session_file: session } = JSON.parse(r.stdout.trim().split("\n").pop() || "{}") as { pane?: unknown; session_file?: unknown });
      } catch {}
      if (typeof pane === "string" && pane) {
        const stampFile = join(opts.stateDir, STAMP);
        const stamp: TuiStamp = { pane, code: this.stamp(), at: new Date().toISOString(), ...(typeof session === "string" && session ? { session } : {}) };
        writeFileSync(`${stampFile}.tmp`, JSON.stringify(stamp));
        renameSync(`${stampFile}.tmp`, stampFile);
      }
    })();
    this.starting.set(bot, work);
    return work.finally(() => {
      this.starting.delete(bot);
      if (reopened) this.open(bot);
    });
  }

  /** Esc in the TUI: stops the running turn. */
  async interrupt(bot: string): Promise<void> {
    await this.herdr(["agent", "send-keys", `cc-${bot}`, "escape"]);
  }

  /** herdr's view of the TUI (`agent get`): its state and transcript, or null when there is no such agent. */
  private async agent(bot: string): Promise<{ status: string; sessionFile: string | null; pane: string | null } | null> {
    const r = await this.herdr(["agent", "get", `cc-${bot}`], 10_000);
    try {
      const a = (JSON.parse(r.stdout) as { result?: { agent?: { agent_status?: unknown; pane_id?: unknown; agent_session?: { kind?: unknown; value?: unknown } } } }).result?.agent;
      if (r.code !== 0 || !a) return null;
      const s = a.agent_session;
      return {
        status: typeof a.agent_status === "string" ? a.agent_status : "unknown",
        sessionFile: s && s.kind === "path" && typeof s.value === "string" ? s.value : null,
        pane: typeof a.pane_id === "string" ? a.pane_id : null,
      };
    } catch {
      return null;
    }
  }

  /**
   * The TUI as the engine's delivery (deliver.ts): messages are typed with `herdr agent prompt` (text as one argv
   * item, no shell; herdr refuses a blocked or not-ready agent before it types anything).
   */
  delivery(bot: string): CcDelivery {
    const target = `cc-${bot}`;
    return {
      // While its TUI is restarted (restartIfStale): not idle, so the engine waits and types into the fresh one.
      state: async () => (this.restarting.has(bot) ? "restarting" : ((await this.agent(bot))?.status ?? "gone")),
      sessionFile: async () => {
        const a = await this.agent(bot);
        if (!a) return null;
        if (a.sessionFile) return a.sessionFile;
        // herdr 0.9 reports none for Claude Code: the one start-bot.sh named for this pane's TUI.
        const dir = this.stateDirs.get(bot);
        if (!dir || !a.pane) return null;
        try {
          const stamp = JSON.parse(readFileSync(join(dir, STAMP), "utf8")) as Partial<TuiStamp>;
          return stamp.pane === a.pane && typeof stamp.session === "string" && existsSync(stamp.session) ? stamp.session : null;
        } catch {
          return null;
        }
      },
      prompt: async (text) => {
        await this.restarting.get(bot)?.done;
        const typed = this.herdr(["agent", "prompt", target, text], 30_000);
        this.typing.set(bot, typed);
        const r = await typed.finally(() => {
          if (this.typing.get(bot) === typed) this.typing.delete(bot);
        });
        let j: { result?: unknown; error?: { code?: unknown; message?: unknown } } = {};
        try {
          j = JSON.parse(r.stdout);
        } catch {}
        if (r.code === 0 && j.result) return { ok: true };
        const code = typeof j.error?.code === "string" ? j.error.code : `exit ${r.code}`;
        const message = typeof j.error?.message === "string" ? j.error.message : (r.stderr || r.stdout).trim().slice(0, 300);
        return { ok: false, code, message };
      },
      clear: async (text) => {
        const keys = clearKeys(text);
        for (let i = 0; i < keys.length; i += 400) await this.herdr(["agent", "send-keys", target, ...keys.slice(i, i + 400)]);
      },
    };
  }
}

/**
 * Keys that empty Claude Code's composer of a text typed there: ctrl+u deletes one shown line (a wrapped line too),
 * backspace joins the line before. Enough pairs for the text at 40 columns or wider; more do nothing on an empty
 * composer. No Esc: it would stop a turn that started meanwhile, and twice on an empty composer opens the rewind menu.
 */
export function clearKeys(text: string): string[] {
  const shown = text.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(line.length / 40)), 0);
  const pairs = Math.min(shown + 2, 2000);
  return Array.from({ length: pairs }, () => ["ctrl+u", "backspace"]).flat();
}

type AuthStatus = { loggedIn?: unknown; authMethod?: unknown; subscriptionType?: unknown };
let authCache: { at: number; status: AuthStatus | null } | null = null;
/** `claude auth status --json` for this host's Claude Code (its login dir: DINOBOT_CLAUDE_CONFIG_DIR), cached a minute. */
async function claudeAuthStatus(env: NodeJS.ProcessEnv, run: typeof runFile) {
  if (authCache && Date.now() - authCache.at < 60_000) return authCache.status;
  const bin = findClaude(env);
  let status: AuthStatus | null = null;
  if (bin) {
    const clean = { ...env };
    for (const k of Object.keys(clean)) if (/^ANTHROPIC_/.test(k)) delete clean[k];
    if (env.DINOBOT_CLAUDE_CONFIG_DIR) clean.CLAUDE_CONFIG_DIR = env.DINOBOT_CLAUDE_CONFIG_DIR;
    const r = await run(bin, ["auth", "status", "--json"], clean, 20_000);
    try {
      const s = JSON.parse(r.stdout) as unknown;
      if (s && typeof s === "object") status = s as AuthStatus;
    } catch {}
  }
  authCache = { at: Date.now(), status };
  return status;
}

/**
 * Whether this host's Claude Code is logged in with a Claude plan. Team and Enterprise logins turn mods off, so
 * OptChat cannot run there: not ready.
 */
export async function claudePlanReady(env: NodeJS.ProcessEnv = process.env, run = runFile): Promise<boolean> {
  const s = await claudeAuthStatus(env, run);
  const sub = typeof s?.subscriptionType === "string" ? s.subscriptionType.toLowerCase() : "";
  return s?.loggedIn === true && s.authMethod === "claude.ai" && sub !== "team" && sub !== "enterprise";
}

/** Whether Claude Code is signed in at all (any login: workers need no mods), as the workers' launch.sh checks it. */
export async function claudeSignedIn(env: NodeJS.ProcessEnv = process.env, run = runFile): Promise<boolean> {
  return (await claudeAuthStatus(env, run))?.loggedIn === true;
}

/** Whether Claude Code is signed in, and its plan (`subscriptionType`, e.g. "max"), for setup's "Choose models". */
export async function claudeLogin(env: NodeJS.ProcessEnv = process.env, run = runFile): Promise<{ loggedIn: boolean; plan: string | null }> {
  const s = await claudeAuthStatus(env, run);
  return { loggedIn: s?.loggedIn === true, plan: typeof s?.subscriptionType === "string" ? s.subscriptionType : null };
}

/** Test hook: forget the cached `claude auth status`. */
export function resetClaudeAuthCache(): void {
  authCache = null;
}
