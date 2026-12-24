/**
 * The newest Sonnet as an exact id, for a compactor that says `anthropic/claude-sonnet` (pi-optchat's newest-sonnet.ts).
 * Claude Code's own alias `sonnet` cannot say it: it is what that Claude Code was built with (it ran 5.5 after 5.6 came out).
 *
 * Asked in this order, per source (a bot's proxy, else the Claude login):
 * 1. The Anthropic Models API (models.ts modelSource, fetchModels), kept an hour, and in a file for the next daemon.
 * 2. It cannot be read: the list it gave last, with what the installed Claude Code names as its Sonnet (the Agent SDK's
 *    supportedModels: no model call, no sign-in), newest first. The API is asked again after 5 minutes.
 * 3. Neither: BUILTIN_SONNET.
 * A summary waits for a list only when none is known. A model that is refused: claude-model.ts steps back to the one before.
 * The file holds model ids and times under a hash of the source's name; no token and no address.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { BUILTIN_SONNET, newestSonnets, type ListedModel } from "pi-optchat/api";
import { botEnv, ccProxyFor, findClaude } from "./launch";
import { fetchModels, modelSource } from "./models";
import { loadSdk } from "./sdk-load";

type Env = Record<string, string | undefined>;

/** The models tried for one summary before Claude Code's alias. */
const TRIED = 3;
const TTL_MS = 60 * 60_000;
const RETRY_MS = 5 * 60_000;
const SDK_MS = 15_000;

export interface LatestSonnetOptions {
  /** Where the lists are kept between daemons; none: in memory only. */
  file?: string;
  /** Test seams: the API's list (throws when it cannot be read); Claude Code's own list; the clock. */
  api?: (botDir: string | undefined, env: Env) => Promise<ListedModel[]>;
  claudeCode?: (botDir: string | undefined, env: Env, signal: AbortSignal) => Promise<ListedModel[]>;
  now?: () => number;
  warn?: (line: string) => void;
}

interface Known {
  /** Exact Sonnet ids, newest first. */
  ids: string[];
  /** When the list is due again. */
  due: number;
}

async function apiModels(botDir: string | undefined, env: Env): Promise<ListedModel[]> {
  const source = modelSource(botDir, env);
  if (!source) throw new Error("no proxy and no current Claude login to ask");
  return fetchModels(source);
}

/** What the installed Claude Code calls its models (`value: "sonnet"`, `resolvedModel: "claude-sonnet-5-6"`). */
export async function claudeCodeModels(botDir: string | undefined, env: Env, cwd: string, signal: AbortSignal): Promise<ListedModel[]> {
  const claude = findClaude(env as NodeJS.ProcessEnv);
  if (!claude) return [];
  const sdk = await loadSdk(env as NodeJS.ProcessEnv);
  const proxy = ccProxyFor(botDir ?? "", env);
  const configDir = proxy ? join(cwd, "claude-config") : env.DINOBOT_CLAUDE_CONFIG_DIR;
  mkdirSync(configDir ?? cwd, { recursive: true, mode: 0o700 });
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  if (signal.aborted) throw new Error("stopped");
  const abort = new AbortController();
  // A session that is never given a message: it only answers what it can run.
  async function* silent(): AsyncGenerator<never> {
    await new Promise<void>((done) => abort.signal.addEventListener("abort", () => done(), { once: true }));
  }
  const base = { ...env, PATH: [dirname(claude), env.PATH ?? ""].filter(Boolean).join(delimiter) };
  const q = sdk.query({
    prompt: silent(),
    options: {
      tools: [],
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
      extraArgs: { "disable-slash-commands": null },
      pathToClaudeCodeExecutable: claude,
      cwd,
      env: { ...botEnv(base, proxy), ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}) },
      abortController: abort,
    },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop = () => {};
  try {
    const late = new Promise<never>((_, no) => {
      timer = setTimeout(() => no(new Error("Claude Code did not list its models")), SDK_MS);
      stop = () => no(new Error("stopped"));
      signal.addEventListener("abort", stop, { once: true });
    });
    const list = await Promise.race([q.supportedModels?.() ?? Promise.resolve([]), late]);
    return list.flatMap((m) => [m.resolvedModel, m.value]).flatMap((id) => (typeof id === "string" ? [{ id }] : []));
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    abort.abort();
    q.close();
  }
}

export class LatestSonnet {
  private readonly lists = new Map<string, Known>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly failing = new Set<string>();
  private loaded = false;
  private readonly stopped = new AbortController();
  constructor(private readonly opts: LatestSonnetOptions = {}) {}

  /** Ends a Claude Code that is being asked, and starts none after: a plugin reload leaves no process behind. */
  async close(): Promise<void> {
    this.stopped.abort();
    await Promise.all(this.pending.values());
  }

  private now() {
    return this.opts.now?.() ?? Date.now();
  }

  /** The exact ids to try for a bot, newest first; never none. */
  async candidates(botDir: string | undefined, env: Env): Promise<string[]> {
    const key = this.key(botDir, env);
    const work = this.refresh(key, botDir, env);
    if (work && !this.lists.get(key)?.ids.length) await work;
    return this.top(key);
  }

  /** The newest one as far as is known now (a status line, a price). A list that is due is read in the background. */
  shown(botDir: string | undefined, env: Env): string {
    const key = this.key(botDir, env);
    void this.refresh(key, botDir, env);
    return this.top(key)[0]!;
  }

  private top(key: string): string[] {
    const ids = this.lists.get(key)?.ids ?? [];
    return ids.length ? ids.slice(0, TRIED) : [BUILTIN_SONNET];
  }

  /** The proxy's address, else one key for the login: an expired login keeps the list it gave. */
  private key(botDir: string | undefined, env: Env): string {
    const name = ccProxyFor(botDir ?? "", env)?.baseUrl.replace(/\/+$/, "") ?? "login";
    return createHash("sha256").update(name).digest("hex").slice(0, 16);
  }

  /** The read under way, a new one when the list is due, or null when it is fresh. It never rejects. */
  private refresh(key: string, botDir: string | undefined, env: Env): Promise<void> | null {
    this.load();
    if (this.stopped.signal.aborted) return null;
    const running = this.pending.get(key);
    if (running) return running;
    if ((this.lists.get(key)?.due ?? 0) > this.now()) return null;
    const work = this.read(key, botDir, env).finally(() => this.pending.delete(key));
    this.pending.set(key, work);
    return work;
  }

  private async read(key: string, botDir: string | undefined, env: Env): Promise<void> {
    try {
      const ids = newestSonnets(await (this.opts.api ?? apiModels)(botDir, env));
      if (!ids.length) throw new Error("it names no Sonnet");
      this.failing.delete(key);
      this.lists.set(key, { ids, due: this.now() + TTL_MS });
      this.save();
    } catch (error) {
      const cwd = join(dirname(this.opts.file ?? join(process.cwd(), "x")), ".cc", "claude-models");
      const ask = this.opts.claudeCode ?? ((b, e, signal) => claudeCodeModels(b, e, cwd, signal));
      const own = this.stopped.signal.aborted ? [] : await ask(botDir, env, this.stopped.signal).catch((): ListedModel[] => []);
      if (this.stopped.signal.aborted) return;
      const last = (this.lists.get(key)?.ids ?? []).map((id) => ({ id }));
      const ids = newestSonnets([...last, ...own]);
      this.lists.set(key, { ids, due: this.now() + RETRY_MS });
      if (this.failing.has(key)) return;
      this.failing.add(key);
      this.opts.warn?.(`[bots] cannot list Claude's models (${(error as Error).message}); the newest Sonnet is taken as ${ids[0] ?? BUILTIN_SONNET}`);
    }
  }

  private load() {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.opts.file) return;
    try {
      const saved = JSON.parse(readFileSync(this.opts.file, "utf8")) as { lists?: Record<string, { ids?: unknown; at?: unknown }> };
      for (const [key, list] of Object.entries(saved.lists ?? {})) {
        const ids = Array.isArray(list?.ids) ? newestSonnets(list.ids.filter((id): id is string => typeof id === "string").map((id) => ({ id }))) : [];
        const at = typeof list?.at === "number" && list.at <= this.now() ? list.at : 0;
        if (ids.length) this.lists.set(key, { ids, due: at + TTL_MS });
      }
    } catch {}
  }

  private save() {
    const file = this.opts.file;
    if (!file) return;
    try {
      const lists = Object.fromEntries([...this.lists].filter(([, l]) => l.ids.length).map(([key, l]) => [key, { ids: l.ids, at: l.due - TTL_MS }]));
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ lists })}\n`, { mode: 0o600 });
      renameSync(tmp, file);
    } catch {}
  }
}

/** Where a bot's summaries ask for the newest Sonnet. */
export interface SonnetSource {
  candidates(botDir: string | undefined, env: Env): Promise<string[]>;
  shown(botDir: string | undefined, env: Env): string;
}

/** Until the plugin starts the real one (useLatestSonnet), as in tests and tools: the built-in id, and no request. */
const builtin: SonnetSource = { candidates: async () => [BUILTIN_SONNET], shown: () => BUILTIN_SONNET };
let current = builtin;

export function useLatestSonnet(source: SonnetSource | null): void {
  current = source ?? builtin;
}
/** The daemon's one source: every bot's summaries, status and the settings screens share its lists. */
export const latestSonnet: SonnetSource = {
  candidates: (botDir, env) => current.candidates(botDir, env),
  shown: (botDir, env) => current.shown(botDir, env),
};
