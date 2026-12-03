/**
 * OptChat memory for a bot that runs on Antigravity (provider `optchat-agy`).
 *
 * One AgyEngine per bot holds the bot's OptChat profile through the shared memory host (memory-host.ts: memory, inbox
 * journal, receipts, summaries) and runs its turns through `agy acp` (the ACP engine session, engine/acp/session.ts):
 * a new agy session per turn whose prompt is the memory's view first, then the message; the memory's tools (zoom,
 * search_memory, date) as an MCP server; the bot's standing instructions through agy's system-prompt `_meta`.
 *
 * Messages wait in the inbox (pending-inputs.json) and go one at a time: a message sent while a turn runs is the next
 * turn. A turn's messages, replies and tool calls go into the memory's log when it ends; the summaries then run on
 * `agy -p` (text only, the owner's agy login), unless the bot's own compactorRunner says pi.
 *
 * A daemon restart kills agy and its turn: the message of that turn is logged unanswered (MemoryHost.recoverInbox),
 * so the bot sees it and it is not answered twice; messages still waiting go once a chat opens.
 */
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { sendWith, Turns } from "pi-optchat/api";
import { MemoryHost, type CcEngineOptions, type InboxItem } from "../cc/memory-host";
import { EngineError, type EngineAccepted, type EngineEvent, type EngineMessage, type EngineSession, type EngineUsage } from "../engine/contract";
import { ANTIGRAVITY_RULES } from "../engine/acp/antigravity";
import { startMemoryMcp, type MemoryMcp } from "../engine/acp/memory-mcp";
import { acpSession, type AcpEngineSession } from "../engine/acp/session";
import { AGY_CAPS } from "../../shared/engines";
import { AgyError, agyEnv, agyPrint, agySlug, findAgy, type AgyModel } from "./cli";

export interface AgyEngineOptions extends CcEngineOptions {
  /** The bot's folder: agy's working folder for its turns. */
  botDir?: string;
  /** The model catalogue (agy models), for the summaries' model slug. */
  catalogue?: () => AgyModel[] | null;
  /** Test seam: the ACP session (default: `agy acp`). */
  acp?: (o: Parameters<typeof acpSession>[0]) => AcpEngineSession;
  /** Test seam: the one-shot completion (default: `agy -p`). */
  print?: typeof agyPrint;
}

/** One log entry of a running turn, as MemoryHost.append takes them. */
type Entry = { kind: "user" | "talk" | "tool" | "echo"; text: string; name?: string; input?: unknown; call?: string; result?: string; isError?: boolean };

/** Asked of every summary run through `agy -p`: agy is an agent, the summary is text alone. */
const TEXT_ONLY = "Answer with text only. Do not use any tools, do not read or write files, and do not run commands.";

/** The contract's session over this engine: `send` goes through the inbox. */
export type AgyEngineSession = EngineSession & { cancel(id: string): boolean };

export class AgyEngine extends MemoryHost {
  readonly acp: AcpEngineSession;
  readonly session: AgyEngineSession;
  private mcp: Promise<MemoryMcp> | null = null;
  private run: { model?: string; effort?: string } = {};
  private entries: Entry[] = [];
  private current: { turn: string; item: InboxItem | null; talked: boolean } | null = null;
  private pumping = false;
  private resumed = false;
  private readonly waiting = new Map<string, { resolve: (a: EngineAccepted) => void; reject: (e: Error) => void }>();
  private readonly sent = new Map<string, Promise<EngineAccepted>>();
  private readonly outs = new Set<(e: EngineEvent) => void>();
  /** Upload folders named by this engine's messages (newest last): agy reads them without asking, in later turns too. */
  private readonly uploads = new Set<string>();
  private uploadsSeeded = false;

  static async open(bot: string, dir: string, opts: AgyEngineOptions = {}): Promise<AgyEngine> {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let engine: AgyEngine | undefined;
    // The memory may start a summary while it opens (one a restart left pending), before the engine exists: it
    // waits for the engine; if the engine is never made, it fails as any summary does and is retried.
    let made!: { resolve: (e: AgyEngine) => void; reject: (e: Error) => void };
    const ready = new Promise<AgyEngine>((resolve, reject) => (made = { resolve, reject }));
    ready.catch(() => {});
    const env = () => opts.env ?? process.env;
    const turns = await Turns.open(dir, `DinoBot Antigravity bot ${bot} (pid ${process.pid})`, () => ({
      compress: async (input, signal) => (engine ?? (await ready)).compress(input, signal),
      warn: (s) => (engine ? engine.warn(s) : opts.warn?.(s)),
      env,
      send: sendWith(env),
      parallel: opts.parallel ?? 4,
    }));
    try {
      engine = new AgyEngine(bot, dir, turns, opts);
      made.resolve(engine);
      return engine;
    } catch (error) {
      made.reject(error as Error);
      await turns.close();
      throw error;
    }
  }

  private constructor(bot: string, dir: string, turns: Turns, readonly agyOpts: AgyEngineOptions) {
    const print = agyOpts.print ?? agyPrint;
    // The engine exists only after super(); the summary callbacks below reach it through this holder.
    const late: { engine?: AgyEngine } = {};
    // The summaries' completion: `agy -p` in an empty folder of the profile, on the chat's model.
    const complete: NonNullable<EngineSession["complete"]> = async (req) => {
      const model = req.model ?? late.engine!.summaryModel();
      const env = { ...(late.engine!.opts.env ?? process.env) };
      const prompt = `<instructions>\n${req.system}\n\n${TEXT_ONLY}\n</instructions>\n\n${req.prompt}`;
      try {
        const { text, result } = await print({ prompt, model, cwd: join(dir, "agy-summaries"), env, signal: req.signal });
        const u = result.usage ?? {};
        const usage: EngineUsage = { kind: "compaction", input: u.input_tokens, output: (u.output_tokens ?? 0) + (u.thinking_tokens ?? 0), cacheRead: u.cache_read_tokens, costUsd: null, model: model ?? null, raw: u };
        return { text, usage };
      } catch (error) {
        if (error instanceof AgyError) throw new EngineError(error.kind === "auth" ? "auth" : error.kind === "quota" ? "rate-limit" : error.kind === "missing" ? "unavailable" : "engine", error.message);
        throw error;
      }
    };
    super(bot, dir, turns, {
      ...agyOpts,
      ownCompactor: {
        label: "Antigravity",
        model: () => late.engine?.summaryModel(),
        run: async (system, prompt, signal) => {
          try {
            const r = await complete({ system, prompt, signal });
            const u = r.usage;
            const tokens = u ? { input_tokens: Math.max(0, (u.input ?? 0) - (u.cacheRead ?? 0)), output_tokens: u.output ?? 0, cache_read_input_tokens: u.cacheRead ?? 0 } : undefined;
            return { text: r.text, ...(tokens ? { tokens } : {}), ...(u?.model ? { model: u.model } : {}) };
          } catch (error) {
            if (signal.aborted) throw error;
            const kind = (error as EngineError).kind;
            return { error: (error as Error).message, ...(kind === "rate-limit" ? { status: 429 } : kind === "auth" ? { status: 401 } : {}) };
          }
        },
      },
    });
    late.engine = this;
    const make = agyOpts.acp ?? acpSession;
    const bin = findAgy(agyOpts.env ?? process.env) ?? "agy";
    this.acp = make({
      command: bin,
      args: ["acp"],
      cwd: agyOpts.botDir ?? dir,
      env: agyEnv(agyOpts.env ?? process.env) as NodeJS.ProcessEnv,
      rules: ANTIGRAVITY_RULES,
      systemPrompt: () => this.systemPrompt(),
      view: () => this.turnView(),
      // The memory's view is framed already (<chat>…</chat>).
      frame: (v) => v,
      // Started here, at session/new (each turn opens a fresh session, before its view is read).
      mcpServers: async (agent) => [(await this.memoryMcp()).server(agent)],
      // The attachments: the profile's images (every [image: …] line, this turn's or an earlier one's) and the
      // daemon's upload folders the messages name.
      directories: (message) => this.readable(dir, message),
      // The memory's own tools (zoom, search_memory, date) never ask the owner; agy asks for every MCP tool.
      trusted: (tool) => tool.startsWith(`${MEMORY_MCP}.`),
      known: (id) => this.receipts.has(id),
      complete,
    });
    this.acp.on((e) => this.onAcp(e));
    this.session = this.makeSession();
  }

  /** The memory's MCP server (zoom, search_memory, date), started on the first session and kept until close. */
  private readable(dir: string, message: EngineMessage): string[] {
    // After a (re)start, the upload folders the memory's log names, newest first (an earlier turn's file, asked about
    // again). The log, not the view: once a turn is summarised the view no longer names its file, but zoom still shows it.
    if (!this.uploadsSeeded) {
      this.uploadsSeeded = true;
      try {
        const found: string[] = [];
        const log = this.memory.root;
        for (let i = log.length - 1; i >= 0 && found.length < MAX_UPLOAD_DIRS; i--)
          for (const path of uploadPaths({ id: "", parts: [{ type: "text", text: log[i]!.text }] }).reverse())
            if (!found.includes(path) && found.length < MAX_UPLOAD_DIRS) found.push(path);
        for (const path of found.reverse()) this.uploads.add(path);
      } catch {}
    }
    for (const path of uploadPaths(message)) {
      this.uploads.delete(path);
      this.uploads.add(path);
    }
    while (this.uploads.size > MAX_UPLOAD_DIRS) this.uploads.delete(this.uploads.values().next().value as string);
    return [join(dir, "images"), ...this.uploads].filter((d) => existsSync(d));
  }

  private memoryMcp(): Promise<MemoryMcp> {
    this.mcp ??= startMemoryMcp((name, args) => this.tool({ name, arguments: args }), { name: MEMORY_MCP });
    return this.mcp;
  }

  /** The model the summaries run on: the chat's, at its thinking level, as agy's own slug. */
  summaryModel(): string | undefined {
    return agySlug(this.run.model, this.run.effort, this.agyOpts.catalogue?.() ?? null) ?? this.run.model;
  }

  /** Before each turn: room talk in, the memory's tools up, the pending summaries done (up to a minute), the view. */
  private async turnView(): Promise<string> {
    try {
      this.received(() => this.turns.between());
    } catch (error) {
      this.warn(`agy ${this.bot}: ${(error as Error).message}`);
    }
    const r = await this.view("60000");
    if (r.status === 200) return (r.json as { view: string }).view;
    this.warn(`agy ${this.bot}: summaries still running; this turn's view has the newest messages unsummarised`);
    return this.memory.render();
  }

  setRun(run: { model?: string; effort?: string }) {
    this.run = { ...run };
    void this.acp.configure?.(this.run);
  }

  /** Messages that waited through a daemon restart go now (a chat opened). */
  resume() {
    if (this.resumed) return;
    this.resumed = true;
    void this.pump();
  }

  protected override wake() {
    if (this.resumed) void this.pump();
  }

  protected override stopping() {
    void this.session.close();
  }

  /** The next queued message to agy, when no turn runs. One at a time: a turn's end sends the next. */
  private async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (!this.closed && !this.turn.running) {
        const item = this.items.find((i) => i.state === "queued");
        if (!item) break;
        item.state = "submitted";
        item.typed = (item.typed ?? 0) + 1;
        item.firstTypedAt ??= Date.now();
        this.saveInbox();
        Object.assign(this.turn, { running: true, since: Date.now(), prompt: item.text, stopped: "" });
        this.deliveryLog({ ev: "sent", id: item.id });
        try {
          const a = await this.acp.send({ id: item.id, parts: [{ type: "text", text: item.text }] });
          if (a.accepted === "before") this.settleItem(item, a);
        } catch (error) {
          // Never taken (agy missing, signed out, no session): it leaves the inbox unlogged, and its sender is told.
          this.turn.running = false;
          this.items = this.items.filter((i) => i !== item);
          this.saveInbox();
          this.deliveryLog({ ev: "undelivered", id: item.id, error: (error as Error).message });
          const e = error instanceof EngineError ? error : new EngineError("undelivered", (error as Error).message);
          this.waiting.get(item.id)?.reject(e);
          this.forget(item.id);
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  private settleItem(item: InboxItem, a: EngineAccepted) {
    this.waiting.get(item.id)?.resolve(a);
    this.waiting.delete(item.id);
  }

  private forget(id: string) {
    this.waiting.delete(id);
    this.sent.delete(id);
  }

  private emitOut(e: EngineEvent) {
    for (const l of [...this.outs]) l(e);
  }

  /** agy's events: to the provider, and the turn's log entries kept for its end. */
  private onAcp(e: EngineEvent) {
    switch (e.type) {
      case "turn.start": {
        const item = e.message !== null ? (this.items.find((i) => i.id === e.message) ?? null) : null;
        this.current = { turn: e.turn, item, talked: false };
        this.entries = [{ kind: "user", text: item?.text ?? e.text ?? "" }];
        if (item) this.settleItem(item, { accepted: "turn", turn: e.turn });
        break;
      }
      case "text":
        if (e.final && this.current?.turn === e.turn && e.text.trim()) {
          this.entries.push({ kind: "talk", text: e.text });
          this.current.talked = true;
        }
        break;
      case "tool":
        if (e.phase === "done" && this.current?.turn === e.turn) {
          const output = e.output ?? "";
          this.entries.push({ kind: "tool", text: `${e.name} ${JSON.stringify(e.input ?? {})}`, name: e.name, input: e.input, call: e.id });
          this.entries.push({ kind: "echo", text: `${e.name}: ${e.isError ? "[error] " : ""}${output}`, name: e.name, call: e.id, result: output, isError: !!e.isError });
        }
        break;
      case "turn.end":
        this.endTurn(e);
        break;
    }
    this.emitOut(e);
    if (e.type === "turn.end") void this.pump();
  }

  /** The turn's messages, replies and tool calls into the memory's log; the next message may go. */
  private endTurn(e: Extract<EngineEvent, { type: "turn.end" }>) {
    if (!this.current || this.current.turn !== e.turn) return;
    const { item, talked } = this.current;
    this.current = null;
    Object.assign(this.turn, { running: false, endedAt: Date.now(), prompt: "", stopped: talked ? "" : (item?.text ?? "") });
    const entries = this.entries.filter((x) => x.text.trim());
    this.entries = [];
    try {
      this.append(entries, () => {});
    } catch (error) {
      this.warn(`agy ${this.bot}: could not log the turn: ${(error as Error).message}`);
    }
    if (item) {
      this.deliveryLog({ ev: "logged", id: item.id, reason: e.reason, ...(e.error ? { error: e.error.kind } : {}) });
      this.forget(item.id);
    }
  }

  private makeSession(): AgyEngineSession {
    const acp = this.acp;
    const session: AgyEngineSession = {
      caps: AGY_CAPS,
      cancel: (id) => {
        if (!this.cancel(id)) return false;
        this.forget(id);
        return true;
      },
      send: (message: EngineMessage) => {
        const again = this.sent.get(message.id);
        if (again) return again;
        if (this.closed) return Promise.reject(new EngineError("unavailable", "the engine session is closed"));
        if (message.parts.some((p) => p.type === "image")) return Promise.reject(new EngineError("protocol", "Antigravity bots take images as files (caps.images: path)"));
        if (this.known(message.id) === "done") {
          const before = Promise.resolve<EngineAccepted>({ accepted: "before", turn: null });
          this.sent.set(message.id, before);
          return before;
        }
        const text = message.parts
          .map((p) => (p.type === "text" ? p.text : p.type === "file" ? `[file: ${p.path}]` : ""))
          .filter(Boolean)
          .join("\n");
        const accepted = new Promise<EngineAccepted>((resolve, reject) => this.waiting.set(message.id, { resolve, reject }));
        this.sent.set(message.id, accepted);
        this.enqueue(text, message.id);
        if (this.known(message.id) === null) {
          this.waiting.get(message.id)?.reject(new EngineError("undelivered", "the message has no text"));
          this.forget(message.id);
        }
        return accepted;
      },
      interrupt: () => acp.interrupt(),
      permission: (id, answer) => acp.permission!(id, answer),
      configure: async (run) => this.setRun(run),
      complete: (req) => acp.complete!(req),
      on: (listener) => {
        this.outs.add(listener);
        return () => void this.outs.delete(listener);
      },
      close: async () => {
        for (const w of [...this.waiting.values()]) w.reject(new EngineError("unavailable", "the engine session closed"));
        this.waiting.clear();
        await acp.close();
        const m = await this.mcp?.catch(() => null);
        this.mcp = null;
        await m?.close();
      },
    };
    return session;
  }

  /** Nothing running and nothing waiting: the engine may close (an engine switch). */
  quiet(): boolean {
    return !this.turn.running && !this.items.length && !this.memory.pending;
  }
}

/**
 * The bots' Antigravity engines, one per bot, opened on first use. `release` asks another engine host to let a bot's
 * profile go (it holds the profile lock while open): a bot switched from Claude Code to Antigravity, or back.
 */
export class AgyHost {
  readonly engines = new Map<string, AgyEngine>();
  private opening = new Map<string, Promise<AgyEngine>>();

  constructor(
    readonly stateDir: string,
    private readonly release: (bot: string) => Promise<void> = async () => {},
  ) {}

  botDir(bot: string) {
    return join(this.stateDir, bot);
  }

  async engine(bot: string, profileDir: string, opts: AgyEngineOptions = {}): Promise<AgyEngine> {
    const had = this.engines.get(bot);
    if (had) {
      if (opts.env) had.setEnv(opts.env);
      return had;
    }
    const pending = this.opening.get(bot);
    if (pending) return pending;
    const p = (async () => {
      await this.release(bot);
      const engine = await AgyEngine.open(bot, profileDir, opts);
      // What died with the last daemon's agy is logged unanswered (its turn cannot go on).
      engine.recoverInbox();
      this.engines.set(bot, engine);
      return engine;
    })().finally(() => this.opening.delete(bot));
    this.opening.set(bot, p);
    return p;
  }

  /** Lets the bot's profile go when its engine is idle; throws while it is busy. */
  async releaseIdle(bot: string) {
    const engine = this.engines.get(bot);
    if (!engine) return;
    if (!engine.quiet()) throw new Error(`${bot} is busy on Antigravity; try again after its turn.`);
    await this.close(bot);
  }

  async close(bot?: string) {
    const bots = bot ? [bot] : [...this.engines.keys()];
    for (const b of bots) {
      await this.engines.get(b)?.close();
      this.engines.delete(b);
    }
  }
}

const MAX_UPLOAD_DIRS = 32;
/** The memory's MCP server name: its tools are `optchat.<tool>` in the timeline. */
const MEMORY_MCP = "optchat";

/**
 * The upload folders a message names: its file parts, the "Path: …" lines of uploadedFileText, and the view's "File: …". Only the daemon's
 * own per-upload folders (…/uploads/upload_<id>/<name>) count, so a line a sender types cannot open any other folder.
 */
export function uploadPaths(message: EngineMessage): string[] {
  const files: string[] = [];
  for (const p of message.parts) {
    if (p.type === "file") files.push(p.path);
    // The folder only: a file name may hold spaces. A message says "Path: …" (uploadedFileText); the memory's view
    // says "File: … (type, size)" (live run, 3 Dec: the restart's seed found nothing until this was read too).
    else if (p.type === "text") for (const m of p.text.matchAll(/(?:Path: |File: |\[file: )(\/[^\s]*?\/uploads\/upload_[A-Za-z0-9-]+)\//g)) files.push(`${m[1]!}/f`);
  }
  return [
    ...new Set(
      files
        .filter((f) => !f.split("/").includes(".."))
        .map((f) => dirname(f))
        .filter((d) => /^upload_[A-Za-z0-9-]+$/.test(basename(d)) && basename(dirname(d)) === "uploads"),
    ),
  ];
}
