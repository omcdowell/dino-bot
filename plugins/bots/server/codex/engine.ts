/**
 * OptChat memory for a bot that runs on OpenAI Codex (provider `optchat-codex`).
 *
 * One CodexEngine per bot holds the bot's OptChat profile through the shared memory host (memory-host.ts: memory,
 * inbox journal, receipts, summaries) and runs turns on one persistent Codex thread through `codex app-server --stdio`
 * (session.ts). The thread id is saved in `<stateDir>/<bot>/codex-thread.json` and resumed across turns, idle parks,
 * and DinoBot daemon restarts.
 *
 * OptChat memory tools (`zoom`, `search_memory`, `date`) attach to the Codex thread as an MCP server (`optchat`).
 * Summaries run through `codex exec --ephemeral --json` (caps.complete, compactorRunner "engine"), unless the bot's
 * own compactorRunner is "pi".
 *
 * Tools run without asking by default (`approvalPolicy: "never"`, `sandbox: "danger-full-access"`). Setting
 * `DINOBOT_CODEX_ASK_PERMISSIONS=1` (or `askPermissions: true`) enables `on-request` approval cards in the app.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { sendWith, Turns } from "pi-optchat/api";
import { isUnknownModel, ModelFallback } from "../cc/claude-model";
import { sdkClaudeComplete, type ClaudeComplete } from "../cc/claude-complete";
import { MemoryHost, compactionUsage, ownCompactorOf, type CcEngineOptions, type InboxItem } from "../cc/memory-host";
import { marked } from "../cc/turn-text";
import { EngineError, type EngineAccepted, type EngineEvent, type EngineMessage, type EngineSession, type EngineUsage } from "../engine/contract";
import { startMemoryMcp, type MemoryMcp } from "../engine/acp/memory-mcp";
import type { IdleStop } from "../engine/idle";
import { CODEX_CAPS, CODEX_SUMMARY_MODEL } from "../../shared/engines";
import { modelListWait } from "../engine/model-list";
import { codexComplete, CodexError } from "./cli";
import type { CodexModel } from "./models";
import { createCodexSession, type CodexEngineSession, type CodexSessionOptions } from "./session";

export interface CodexEngineOptions extends CcEngineOptions {
  /** The bot's folder: Codex's working folder for turns. */
  botDir?: string;
  /** Bot state directory where `codex-thread.json` is stored (default: `<profileDir>/codex-state`). */
  stateDir?: string;
  /** The live model catalogue (`model/list`), used to pick the summary model and effort. */
  catalogue?: () => CodexModel[] | null;
  /** Reads that catalogue (the provider's shared cache; [] when it cannot): a summary waits for it when none is loaded yet. */
  models?: (env: NodeJS.ProcessEnv) => Promise<CodexModel[]>;
  /** Ask the owner before Codex runs commands/edits. Default: env DINOBOT_CODEX_ASK_PERMISSIONS=1. */
  askPermissions?: boolean;
  /** Test seam: custom CodexSession factory. */
  codex?: (opts: CodexSessionOptions) => CodexEngineSession;
  /** Test seam: custom one-shot completion (default: `codex exec --ephemeral --json`). */
  complete?: typeof codexComplete;
  /** A Claude compactor's summaries (CR1): one Claude Code call (default: the Claude Agent SDK, cc/claude-complete.ts). */
  claudeComplete?: ClaudeComplete;
}

type Entry = {
  kind: "user" | "talk" | "tool" | "echo";
  text: string;
  name?: string;
  input?: unknown;
  call?: string;
  result?: string;
  isError?: boolean;
};

const TEXT_ONLY = "Answer with text only. Do not use any tools, do not read or write files, and do not run commands.";
const MEMORY_MCP = "optchat";

export type CodexHostedSession = EngineSession & { cancel(id: string): boolean; compact(): Promise<boolean>; threadId(): string | null };

export class CodexEngine extends MemoryHost {
  readonly codex: CodexEngineSession;
  readonly session: CodexHostedSession;
  private mcp: Promise<MemoryMcp> | null = null;
  private run: { model?: string; effort?: string } = {};
  private entries: Entry[] = [];
  private current: { turn: string; item: InboxItem | null; talked: boolean; steered: InboxItem[] } | null = null;
  private pumping = false;
  private resumed = false;
  private readonly waiting = new Map<string, { resolve: (a: EngineAccepted) => void; reject: (e: Error) => void }>();
  private readonly sent = new Map<string, Promise<EngineAccepted>>();
  private readonly outs = new Set<(e: EngineEvent) => void>();

  static async open(bot: string, dir: string, opts: CodexEngineOptions = {}): Promise<CodexEngine> {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let engine: CodexEngine | undefined;
    let made!: { resolve: (e: CodexEngine) => void; reject: (e: Error) => void };
    const ready = new Promise<CodexEngine>((resolve, reject) => (made = { resolve, reject }));
    ready.catch(() => {});
    const env = () => opts.env ?? process.env;
    const turns = await Turns.open(dir, `DinoBot Codex bot ${bot} (pid ${process.pid})`, () => ({
      compress: async (input, signal) => (engine ?? (await ready)).compress(input, signal),
      warn: (s) => (engine ? engine.warn(s) : opts.warn?.(s)),
      env,
      send: sendWith(env),
      parallel: opts.parallel ?? 4,
    }));
    try {
      engine = new CodexEngine(bot, dir, turns, opts);
      made.resolve(engine);
      return engine;
    } catch (error) {
      made.reject(error as Error);
      await turns.close();
      throw error;
    }
  }

  private constructor(bot: string, dir: string, turns: Turns, readonly codexOpts: CodexEngineOptions) {
    const runComplete = codexOpts.complete ?? codexComplete;
    const claudeComplete = codexOpts.claudeComplete ?? sdkClaudeComplete();
    const claudeModel = new ModelFallback();
    const late: { engine?: CodexEngine } = {};
    const read = codexOpts.models;
    const listed = modelListWait(() => codexOpts.catalogue?.() ?? null, read && (() => read(late.engine!.opts.env ?? process.env)));
    const complete: NonNullable<EngineSession["complete"]> = async (req) => {
      const pick = late.engine!.summaryModel(await listed(req.signal));
      const model = req.model ?? pick.model;
      const effort = req.effort ?? pick.effort;
      const env = { ...(late.engine!.opts.env ?? process.env) };
      const prompt = `<instructions>\n${req.system}\n\n${TEXT_ONLY}\n</instructions>\n\n${req.prompt}`;
      try {
        const res = await runComplete({ prompt, model, effort, cwd: join(dir, "codex-summaries"), env, signal: req.signal });
        const usage: EngineUsage = {
          kind: "compaction",
          input: res.usage?.input,
          output: res.usage?.output,
          cacheRead: res.usage?.cacheRead,
          costUsd: null,
          model: model ?? null,
          raw: res.usage,
        };
        return { text: res.text, usage };
      } catch (error) {
        if (error instanceof CodexError) {
          const kind = error.kind === "auth" ? "auth" : error.kind === "quota" ? "rate-limit" : error.kind === "missing" ? "unavailable" : "engine";
          throw new EngineError(kind, error.message);
        }
        throw error;
      }
    };
    super(bot, dir, turns, {
      ...codexOpts,
      // A Claude compactor (CR1: never pi; Codex has no Claude of its own): one Claude Code call on the SDK and route
      // the Claude Code bots already use. Failing, Codex's own summary model runs it (MemoryHost.runClaude).
      ownCompactor: ownCompactorOf("Codex", () => late.engine?.summaryModelLabel(), complete, {
        label: (c) => `${claudeModel.shown(c.model)} (Claude Code)`,
        run: async (c, system, prompt, signal) => {
          const ask = (model: string) =>
            claudeComplete({
              system,
              prompt,
              model,
              effort: c.thinking,
              cwd: join(dir, "claude-summaries"),
              ...(codexOpts.botDir ? { botDir: codexOpts.botDir } : {}),
              env: { ...(late.engine!.opts.env ?? process.env) },
              signal,
            });
          const r = await ask(claudeModel.model(c.model)).catch((error) => {
            const alias = isUnknownModel(String((error as Error)?.message ?? error)) ? claudeModel.refused(c.model) : null;
            if (!alias) throw error;
            return ask(alias);
          });
          if (r.model) claudeModel.ran(c.model, r.model);
          const u = r.usage ?? {};
          const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x > 0 ? x : 0);
          const tokens = { input_tokens: n(u.input_tokens), output_tokens: n(u.output_tokens), cache_read_input_tokens: n(u.cache_read_input_tokens), cache_creation_input_tokens: n(u.cache_creation_input_tokens) };
          return { text: r.text, tokens, model: r.model ?? c.model, costUsd: r.costUsd ?? null, engine: "Claude Code" };
        },
      }),
    });
    late.engine = this;

    const make = codexOpts.codex ?? createCodexSession;
    const ask = codexAsksPermissions(codexOpts);
    this.codex = make({
      cwd: codexOpts.botDir ?? dir,
      stateDir: codexOpts.stateDir ?? join(dir, "codex-state"),
      env: codexOpts.env ?? process.env,
      askPermissions: ask,
      context: () => this.turnContextNow(),
      mcpServer: () => this.memoryMcp(),
      known: (id) => this.receipts.has(id),
      complete,
    });
    this.codex.on((e) => this.onCodex(e));
    // A summary's usage (on this engine, pi or elsewhere) goes to the provider: the chat's ledger (usage.json).
    this.onEvent((e) => {
      if (e.type === "extra-usage") this.emitOut({ type: "usage", turn: this.current?.turn ?? null, usage: compactionUsage(e) });
    });
    this.session = this.makeSession();
  }

  private memoryMcp(): Promise<MemoryMcp> {
    this.mcp ??= startMemoryMcp((name, args) => this.tool({ name, arguments: args }), { name: MEMORY_MCP });
    return this.mcp;
  }

  /** Summary model and effort: CODEX_SUMMARY_MODEL when listed, else the chat model at its lowest effort. */
  summaryModel(catalogue: CodexModel[] | null = this.codexOpts.catalogue?.() ?? null): { model?: string; effort?: string } {
    const own = catalogue?.find((c) => c.id === CODEX_SUMMARY_MODEL.id);
    if (own) {
      const effort = own.efforts.some((e) => e.id === CODEX_SUMMARY_MODEL.level) ? CODEX_SUMMARY_MODEL.level : own.efforts[0]?.id;
      return { model: own.id, ...(effort ? { effort } : {}) };
    }
    const lowest = catalogue?.find((c) => c.id === this.run.model)?.efforts[0]?.id;
    return { ...(this.run.model ? { model: this.run.model } : {}), ...(lowest ? { effort: lowest } : {}) };
  }

  summaryModelLabel(): string | undefined {
    const s = this.summaryModel();
    if (!s.model) return undefined;
    return s.effort ? `${s.model} · ${s.effort}` : s.model;
  }

  private async turnContextNow() {
    try {
      this.received(() => this.turns.between());
    } catch (error) {
      this.warn(`codex ${this.bot}: ${(error as Error).message}`);
    }
    const context = await this.turnContext(60_000);
    if (!context.settled) {
      this.warn(`codex ${this.bot}: summaries still running; this turn's view has the newest messages unsummarised`);
    }
    return { context, logLength: this.memory.root.length };
  }

  setRun(run: { model?: string; effort?: string }) {
    this.run = { ...run };
    void this.codex.configure?.(this.run);
  }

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

  private async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (!this.closed) {
        const item = this.items.find((i) => i.state === "queued");
        if (!item) break;
        if (this.turn.running) {
          if (!(await this.steerInto(item))) break;
          continue;
        }
        item.state = "submitted";
        item.typed = (item.typed ?? 0) + 1;
        item.firstTypedAt ??= Date.now();
        this.saveInbox();
        Object.assign(this.turn, { running: true, since: Date.now(), prompt: item.text, stopped: "" });
        this.deliveryLog({ ev: "sent", id: item.id });
        try {
          const accepted = await this.codex.send({ id: item.id, parts: [{ type: "text", text: item.text }] });
          if (accepted.accepted === "before") this.settleItem(item, accepted);
        } catch (error) {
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

  private async steerInto(item: InboxItem): Promise<boolean> {
    if (!this.current) return false;
    const accepted = await this.codex.steer({ id: item.id, parts: [{ type: "text", text: item.text }] }).catch(() => null);
    if (!accepted) return false;
    item.state = "submitted";
    item.typed = (item.typed ?? 0) + 1;
    item.firstTypedAt ??= Date.now();
    this.saveInbox();
    this.deliveryLog({ ev: "steered", id: item.id, turn: this.current?.turn ?? accepted.turn });
    this.settleItem(item, accepted);
    return true;
  }

  private settleItem(item: InboxItem, accepted: EngineAccepted) {
    this.waiting.get(item.id)?.resolve(accepted);
    this.waiting.delete(item.id);
  }

  private forget(id: string) {
    this.waiting.delete(id);
    this.sent.delete(id);
  }

  private emitOut(e: EngineEvent) {
    for (const l of [...this.outs]) l(e);
  }

  private onCodex(e: EngineEvent) {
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
          this.entries.push({
            kind: "echo",
            text: `${e.name}: ${e.isError ? "[error] " : ""}${output}`,
            name: e.name,
            call: e.id,
            result: output,
            isError: Boolean(e.isError),
          });
        }
        break;
      case "turn.end":
        this.endTurn(e);
        break;
    }
    this.emitOut(e);
    if (e.type === "turn.end") void this.pump();
  }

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
      this.warn(`codex ${this.bot}: could not log the turn: ${(error as Error).message}`);
    }
    // A failed turn's text may be missing from the thread: unsynced, the next turn gets the memory in front.
    if (e.reason !== "error") this.codex.syncLogLength(this.memory.root.length);
    for (const it of item ? [item, ...steered] : steered) {
      this.deliveryLog({ ev: "logged", id: it.id, reason: e.reason, ...(e.error ? { error: e.error.kind } : {}) });
      this.forget(it.id);
    }
  }

  private makeSession(): CodexHostedSession {
    const codex = this.codex;
    return {
      caps: CODEX_CAPS,
      cancel: (id) => {
        if (!this.cancel(id)) return false;
        this.forget(id);
        return true;
      },
      compact: () => codex.compact(),
      threadId: () => codex.threadId(),
      send: (message: EngineMessage) => {
        const again = this.sent.get(message.id);
        if (again) return again;
        if (this.closed) return Promise.reject(new EngineError("unavailable", "the engine session is closed"));
        if (message.parts.some((p) => p.type === "image")) {
          return Promise.reject(new EngineError("protocol", "Codex bots take images as files (caps.images: path)"));
        }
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
      interrupt: () => codex.interrupt(),
      park: async () => (this.closed || this.turn.running || this.items.length || this.memory.pending ? false : codex.park!()),
      permission: (id, answer) => codex.permission!(id, answer),
      configure: async (run) => this.setRun(run),
      complete: (req) => codex.complete!(req),
      on: (listener) => {
        this.outs.add(listener);
        return () => void this.outs.delete(listener);
      },
      close: async () => {
        for (const w of [...this.waiting.values()]) w.reject(new EngineError("unavailable", "the engine session closed"));
        this.waiting.clear();
        await codex.close();
        const m = await this.mcp?.catch(() => null);
        this.mcp = null;
        await m?.close();
      },
    };
  }

  quiet(): boolean {
    return !this.turn.running && !this.items.length && !this.memory.pending;
  }
}

export class CodexHost {
  readonly engines = new Map<string, CodexEngine>();
  private opening = new Map<string, Promise<CodexEngine>>();
  /** The plugin stops: no engine opens any more. */
  private shut = false;

  constructor(
    readonly stateDir: string,
    private readonly release: (bot: string) => Promise<void> = async () => {},
    private readonly idle?: IdleStop,
  ) {}

  botDir(bot: string): string {
    return join(this.stateDir, bot);
  }

  async engine(bot: string, profileDir: string, opts: CodexEngineOptions = {}): Promise<CodexEngine> {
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
      const engine = await CodexEngine.open(bot, profileDir, { stateDir: this.botDir(bot), ...opts });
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

  async releaseIdle(bot: string): Promise<void> {
    const engine = this.engines.get(bot);
    if (!engine) return;
    if (!engine.quiet()) throw new Error(`${bot} is busy on Codex; try again after its turn.`);
    await this.close(bot);
  }

  /** The plugin stops: closes every engine, and none opens any more. */
  async stop() {
    this.shut = true;
    await this.close();
  }

  async close(bot?: string): Promise<void> {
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

export function codexAsksPermissions(opts: Pick<CodexEngineOptions, "askPermissions" | "env"> = {}): boolean {
  if (opts.askPermissions !== undefined) return opts.askPermissions;
  const env = opts.env ?? process.env;
  const v = env.DINOBOT_CODEX_ASK_PERMISSIONS?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}
