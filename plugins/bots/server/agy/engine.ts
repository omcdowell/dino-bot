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
 * `agy -p` (text only, the owner's agy login; compactorRunner "engine", the default for an engine with caps.complete),
 * unless the bot's own compactorRunner says pi (shared/compactor-runner.ts).
 *
 * Tools run without asking: agy starts with `--dangerously-skip-permissions` (the owner's choice, 4 Dec: "agy default
 * for everyone should be dangerously approve all"), and any permission request agy still sends is allowed at once.
 * DINOBOT_AGY_ASK_PERMISSIONS=1 (or `askPermissions: true`) brings back the app's permission cards.
 *
 * A daemon restart kills agy and its turn: the message of that turn is logged unanswered (MemoryHost.recoverInbox),
 * so the bot sees it and it is not answered twice; messages still waiting go once a chat opens.
 */
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { sendWith, Turns } from "pi-optchat/api";
import type { ClaudeComplete } from "../cc/claude-complete";
import { claudeCodeRoute } from "../cc/claude-route";
import { MemoryHost, compactionUsage, ownCompactorOf, type CcEngineOptions, type InboxItem } from "../cc/memory-host";
import { EngineError, ledgerTokens, type EngineAccepted, type EngineEvent, type EngineMessage, type EngineSession, type EngineUsage } from "../engine/contract";
import { ANTIGRAVITY_RULES } from "../engine/acp/antigravity";
import { startMemoryMcp, type MemoryMcp } from "../engine/acp/memory-mcp";
import { acpSession, type AcpEngineSession } from "../engine/acp/session";
import type { TurnContextSource } from "../engine/turn-context";
import { AGY_CAPS, AGY_SUMMARY_MODEL } from "../../shared/engines";
import { modelListWait } from "../engine/model-list";
import { AgyError, agyEnv, agyPrint, agySlug, findAgy, type AgyModel } from "./cli";
import type { IdleStop } from "../engine/idle";
import { marked } from "../cc/turn-text";

export interface AgyEngineOptions extends CcEngineOptions {
  /** The bot's folder: agy's working folder for its turns. */
  botDir?: string;
  /** The model catalogue (agy models) as far as it is loaded, for the summaries' model slug. */
  catalogue?: () => AgyModel[] | null;
  /** Reads that catalogue (the provider's shared cache; [] when it cannot): a summary waits for it when none is loaded yet. */
  models?: (env: NodeJS.ProcessEnv) => Promise<AgyModel[]>;
  /** Test seam: how long a summary waits for the list. */
  modelsWaitMs?: number;
  /** Ask the owner (permission cards) before agy's tools run, instead of the default auto-approve. Default: env DINOBOT_AGY_ASK_PERMISSIONS=1. */
  askPermissions?: boolean;
  /** Test seam: the ACP session (default: `agy acp`). */
  acp?: (o: Parameters<typeof acpSession>[0]) => AcpEngineSession;
  /** Test seam: the one-shot completion (default: `agy -p`). */
  print?: typeof agyPrint;
  /** Test seam: a Claude compactor's Claude Code call (default: the Claude Agent SDK, cc/claude-complete.ts). */
  claudeComplete?: ClaudeComplete;
  /** Test seam: whether this computer has Claude Code (default: findClaude). */
  claudeInstalled?: () => boolean;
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
  /** The running turn: its first message, and the ones steered into it (logged with it, in order). */
  private current: { turn: string; item: InboxItem | null; talked: boolean; steered: InboxItem[] } | null = null;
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
    const read = agyOpts.models;
    const listed = modelListWait(() => agyOpts.catalogue?.() ?? null, read && (() => read(late.engine!.opts.env ?? process.env)), agyOpts.modelsWaitMs);
    // The summaries' completion: `agy -p` in an empty folder of the profile, on the summary model (summaryModel).
    const complete: NonNullable<EngineSession["complete"]> = async (req) => {
      const model = req.model ?? late.engine!.summaryModel(await listed(req.signal));
      const env = { ...(late.engine!.opts.env ?? process.env) };
      const prompt = `<instructions>\n${req.system}\n\n${TEXT_ONLY}\n</instructions>\n\n${req.prompt}`;
      try {
        const { text, result } = await print({ prompt, model, cwd: join(dir, "agy-summaries"), env, signal: req.signal });
        const u = result.usage ?? {};
        const usage: EngineUsage = { kind: "compaction", input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_tokens, costUsd: null, model: model ?? null, raw: u };
        return { text, usage };
      } catch (error) {
        if (error instanceof AgyError) throw new EngineError(error.kind === "auth" ? "auth" : error.kind === "quota" ? "rate-limit" : error.kind === "missing" ? "unavailable" : "engine", error.message);
        throw error;
      }
    };
    super(bot, dir, turns, {
      ...agyOpts,
      // A Claude compactor (CR1: never pi): Claude Code, on the exact model the profile names (CS1); else agy's own Claude
      // model at the profile's level (`agy models` lists claude-sonnet-5-5-<level> on the owner's plan), when this
      // account's list has it; else agy's summary model.
      ownCompactor: ownCompactorOf("Antigravity", () => late.engine?.summaryModel(), complete, [
        claudeCodeRoute({ dir, botDir: agyOpts.botDir, env: () => late.engine?.opts.env ?? agyOpts.env ?? process.env, complete: agyOpts.claudeComplete, installed: agyOpts.claudeInstalled }),
        {
          name: "Antigravity",
          // Until the list is loaded: the name the profile gives, not one agy may not have.
          label: (c) => (agyOpts.catalogue?.() ? late.engine?.claudeModel(c, agyOpts.catalogue()!) : c.model),
          run: async (c, system, prompt, signal) => {
            const list = await listed(signal);
            if (!list) return { error: `agy's model list could not be read (agy models: not installed, signed out or no answer), so no agy name for ${c.model} is known` };
            const model = late.engine!.claudeModel(c, list);
            if (!model) return { error: `agy lists no ${c.model} for this account` };
            try {
              const r = await complete({ system, prompt: prompt.map((b) => b.text).join("\n\n"), signal, model });
              return { text: r.text, ...(r.usage ? { tokens: ledgerTokens(r.usage) } : {}), model, engine: "Antigravity" };
            } catch (error) {
              if (signal.aborted) throw error;
              return { error: (error as Error).message };
            }
          },
        },
      ]),
    });
    late.engine = this;
    const make = agyOpts.acp ?? acpSession;
    const bin = findAgy(agyOpts.env ?? process.env) ?? "agy";
    const ask = agyAsksPermissions(agyOpts);
    this.acp = make({
      command: bin,
      args: agyAcpArgs(ask),
      cwd: agyOpts.botDir ?? dir,
      // Read at each start of agy: the env the host last gave (setEnv: the bot's current chat, its PASEO_AGENT_ID).
      env: () => agyEnv(this.opts.env ?? process.env) as NodeJS.ProcessEnv,
      rules: ANTIGRAVITY_RULES,
      // The turn context every engine gets (engine/turn-context.ts), built by the memory host.
      context: () => this.turnContextNow(),
      // Started here, at session/new (each turn opens a fresh session, before its view is read).
      mcpServers: async (agent) => [(await this.memoryMcp()).server(agent)],
      // The attachments: the profile's images (every [image: …] line, this turn's or an earlier one's) and the
      // daemon's upload folders the messages name.
      directories: (message) => this.readable(dir, message),
      // Auto-approve (default): a request agy sends despite the flag is allowed too, with no card. Asking: the memory's
      // own tools (zoom, search_memory, date) still never ask the owner; agy asks for every MCP tool.
      trusted: ask ? (tool) => tool.startsWith(`${MEMORY_MCP}.`) : () => true,
      known: (id) => this.receipts.has(id),
      complete,
    });
    this.acp.on((e) => this.onAcp(e));
    // A summary's usage (on this engine, pi or elsewhere) goes to the provider: the chat's ledger (usage.json).
    this.onEvent((e) => {
      if (e.type === "extra-usage") this.emitOut({ type: "usage", turn: this.current?.turn ?? null, usage: compactionUsage(e) });
    });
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

  /**
   * agy's slug for a Claude compactor (`claude-sonnet-5-5` + medium -> `claude-sonnet-5-5-medium`); a version agy does not
   * list: its newest of the same family; undefined when agy lists none of that family.
   */
  claudeModel(c: { model: string; thinking: string }, catalogue: AgyModel[]): string | undefined {
    const level = c.thinking === "minimal" || c.thinking === "off" ? "low" : c.thinking === "xhigh" || c.thinking === "max" ? "high" : c.thinking;
    if (catalogue.some((m) => m.id === c.model)) return agySlug(c.model, level, catalogue);
    // A version agy does not list (profiles name Sonnet 5.6, agy lists 5.5; STEER-2, 22 Dec): agy's newest model of the
    // same family (all `claude-sonnet`, the newest Sonnet, asks for), preferring one with this level, as Claude Code's `sonnet` alias does. Never another family.
    const family = /^claude-([a-z]+)(?:-\d|$)/.exec(c.model)?.[1];
    if (!family) return undefined;
    const version = (id: string) => (new RegExp(`^claude-${family}-(\\d+(?:-\\d+)*)$`).exec(id)?.[1] ?? "").split("-").filter(Boolean).map(Number);
    const newer = (a: number[], b: number[]) => {
      for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
      return false;
    };
    const same = catalogue.filter((m) => version(m.id).length > 0);
    const pool = same.some((m) => m.levels.some((l) => l.id === level)) ? same.filter((m) => m.levels.some((l) => l.id === level)) : same;
    const best = pool.reduce<(typeof pool)[number] | undefined>((b, m) => (!b || newer(version(m.id), version(b.id)) ? m : b), undefined);
    return best ? agySlug(best.id, level, catalogue) : undefined;
  }

  /**
   * The model the summaries run on, as agy's own slug: AGY_SUMMARY_MODEL (Hydrogen, low) whatever the chat's, when the
   * account's model list has it; else the chat's model at its lowest thinking level. A summary is one short line; on
   * the chat's medium level thinking was 93% of summary output (4 Dec). No list (a summary
   * waits for it first, so it could not be read): the chat's model as it is.
   */
  summaryModel(catalogue: AgyModel[] | null = this.agyOpts.catalogue?.() ?? null): string | undefined {
    const own = catalogue?.find((c) => c.id === AGY_SUMMARY_MODEL.id);
    if (own) return agySlug(own.id, own.levels.some((l) => l.id === AGY_SUMMARY_MODEL.level) ? AGY_SUMMARY_MODEL.level : own.levels[0]?.id, catalogue);
    const lowest = catalogue?.find((c) => c.id === this.run.model)?.levels[0]?.id;
    return agySlug(this.run.model, lowest, catalogue) ?? this.run.model;
  }

  /**
   * Before each turn: room talk in, the memory's tools up, then the turn context (engine/turn-context.ts): the pending
   * summaries done (up to a minute, else the view with the newest messages unsummarised), the standing instructions,
   * the previous exchange from the log. Each turn is a fresh agy session.
   */
  private async turnContextNow(): Promise<TurnContextSource> {
    try {
      this.received(() => this.turns.between());
    } catch (error) {
      this.warn(`agy ${this.bot}: ${(error as Error).message}`);
    }
    const ctx = await this.turnContext(60_000);
    if (!ctx.settled) this.warn(`agy ${this.bot}: summaries still running; this turn's view has the newest messages unsummarised`);
    return ctx;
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
    return this.session.close();
  }

  /**
   * The queued messages to agy: into the running turn while it can take them (agy steers: caps.steer "into-turn"), else
   * the next one starts a turn once none runs (a turn's end sends it).
   */
  private async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (!this.closed) {
        const item = this.items.find((i) => i.state === "queued");
        if (!item) break;
        if (this.turn.running) {
          if (!this.steerInto(item)) break;
          continue;
        }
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

  /** The message into the running turn now; false: it waits for the next turn (none has started, or it cannot take it). */
  private steerInto(item: InboxItem): boolean {
    if (!this.current) return false;
    const accepted = this.acp.steer({ id: item.id, parts: [{ type: "text", text: item.text }] });
    if (!accepted) return false;
    // turn.input (from steer, at once) put it in the turn's log entries, after what the model said before it.
    item.state = "submitted";
    item.typed = (item.typed ?? 0) + 1;
    item.firstTypedAt ??= Date.now();
    this.saveInbox();
    this.deliveryLog({ ev: "steered", id: item.id, turn: this.current.turn });
    void accepted.then((a) => this.settleItem(item, a), () => {});
    return true;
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
        this.current = { turn: e.turn, item, talked: false, steered: [] };
        this.entries = [{ kind: "user", text: item?.text ?? e.text ?? "" }];
        if (item) this.settleItem(item, { accepted: "turn", turn: e.turn });
        break;
      }
      case "turn.input": {
        if (this.current?.turn !== e.turn) break;
        const item = e.message !== null ? (this.items.find((i) => i.id === e.message) ?? null) : null;
        this.entries.push({ kind: "user", text: item?.text ?? e.text ?? "" });
        if (item) this.current.steered.push(item);
        // What the model says from here answers this message.
        this.current.talked = false;
        break;
      }
      case "text":
        if (this.current?.turn === e.turn) this.written.add(e.text, !e.final);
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
    const { item, talked, steered } = this.current;
    this.current = null;
    const last = steered.at(-1) ?? item;
    Object.assign(this.turn, { running: false, endedAt: Date.now(), prompt: "", stopped: talked ? "" : (last?.text ?? "") });
    const entries = this.entries.filter((x) => x.text.trim());
    this.entries = [];
    // Cut off (its process died, the plugin stops) or failed while it wrote: the log says so, as the bot reads it.
    const said = e.reason === "error" ? entries.findLast((x) => x.kind === "talk") : undefined;
    if (said) said.text = marked(said.text);
    try {
      this.append(entries, () => {});
    } catch (error) {
      this.warn(`agy ${this.bot}: could not log the turn: ${(error as Error).message}`);
    }
    for (const it of item ? [item, ...steered] : steered) {
      this.deliveryLog({ ev: "logged", id: it.id, reason: e.reason, ...(e.error ? { error: e.error.kind } : {}) });
      this.forget(it.id);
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
      // Idle-stop: only with nothing in the memory side's inbox or turn either.
      park: async () => (this.closed || this.turn.running || this.items.length || this.memory.pending ? false : acp.park()),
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
  /** The plugin stops: no engine opens any more. */
  private shut = false;

  constructor(
    readonly stateDir: string,
    private readonly release: (bot: string) => Promise<void> = async () => {},
    /** Engine idle-stop (engine/idle.ts): each open engine's agy process stops when idle. */
    private readonly idle?: IdleStop,
  ) {}

  botDir(bot: string) {
    return join(this.stateDir, bot);
  }

  async engine(bot: string, profileDir: string, opts: AgyEngineOptions = {}): Promise<AgyEngine> {
    const had = this.engines.get(bot);
    // A closing engine is never handed out (close drops it first; this is the guard).
    if (had && !had.closed) {
      if (opts.env) had.setEnv(opts.env);
      return had;
    }
    const pending = this.opening.get(bot);
    if (pending) return pending;
    if (this.shut) throw new Error("the bots plugin is stopping");
    const p = (async () => {
      await this.release(bot);
      const engine = await AgyEngine.open(bot, profileDir, opts);
      // What died with the last daemon's agy is logged unanswered (its turn cannot go on).
      if (this.shut) {
        await engine.close();
        throw new Error("the bots plugin is stopping");
      }
      engine.recoverInbox();
      this.engines.set(bot, engine);
      this.idle?.follow(bot, engine.session);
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

  /** The plugin stops: closes every engine, and none opens any more. */
  async stop() {
    this.shut = true;
    await this.close();
  }

  async close(bot?: string) {
    const close = async (b: string) => {
      this.idle?.forget(b);
      // Out of the map before it closes: an open asked meanwhile gets a new engine, never the closing one.
      const engine = this.engines.get(b);
      this.engines.delete(b);
      await engine?.close();
    };
    // All at once: the daemon waits for a stopping plugin only so long.
    await Promise.all(bot ? [close(bot)] : [...[...this.engines.keys()].map(close), ...[...this.opening.values()].map((p) => p.catch(() => {}))]);
  }
}

/** Whether agy's tools ask the owner first: `askPermissions`, else DINOBOT_AGY_ASK_PERMISSIONS=1. Default: no (auto-approve). */
export function agyAsksPermissions(opts: Pick<AgyEngineOptions, "askPermissions" | "env"> = {}): boolean {
  if (opts.askPermissions !== undefined) return opts.askPermissions;
  const v = (opts.env ?? process.env).DINOBOT_AGY_ASK_PERMISSIONS?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

/** `agy acp`'s arguments: auto-approve unless the owner asked for permission cards. */
export function agyAcpArgs(ask: boolean): string[] {
  return ask ? ["acp"] : ["acp", "--dangerously-skip-permissions"];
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
