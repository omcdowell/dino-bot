/**
 * OptChat memory for a bot that runs on Claude Code (provider `optchat-cc`).
 *
 * One CcEngine per bot holds the bot's OptChat profile: pi-optchat's own Memory (log, summary tree, view), its
 * profile lock (lock.sock, so a pi chat and a Claude Code chat never share a profile), the inbox journal
 * (pending-inputs.json, pi-optchat's file) and the compaction jobs. The bot's Claude Code TUI runs in herdr with the
 * mods in ../../claude-code/; they reach the engine over loopback HTTP (CcHost) with the bot's own bearer token.
 *
 * Compactions run in the TUI by default: Memory's compressor queues a job, the inbox mod takes it and answers it with
 * `$.model.complete` (the session's own client and login), and posts the line back. Or, per bot or host default
 * (compactor-runner.ts), the host's pi answers it (pi-runner.ts: the pi CLI on the host's pi sign-in, any model pi has),
 * falling back to the TUI when pi fails. DinoBot never calls a model API itself.
 *
 * Two halves (engine contract U3): the memory host (memory-host.ts: memory, inbox, receipts, turn state, compaction,
 * replay), which any engine would share, and the Claude Code bridge (bridge.ts: typing and acks, the mods' routes).
 * A CcEngine is a memory host with its bridge.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";
import { sendWith, Turns } from "pi-optchat/api";
import { CcBridge } from "./bridge";
import type { CcDelivery } from "./deliver";
import { MemoryHost, type CcEngineOptions } from "./memory-host";

export {
  compactorModel,
  compactorModelId,
  compactorPlan,
  hasMemory,
  type CcEngineOptions,
  type CcEvent,
  type CcImage,
  type CcJob,
  type CcJobResult,
  type CompactorPlan,
} from "./memory-host";
export { runUsage } from "./bridge";

export class CcEngine extends MemoryHost {
  readonly token = randomBytes(24).toString("base64url");
  private readonly bridge: CcBridge;

  private constructor(bot: string, dir: string, turns: Turns, opts: CcEngineOptions) {
    super(bot, dir, turns, opts);
    this.bridge = new CcBridge(this, opts);
    this.setDelivery(opts.delivery);
    this.bridge.start();
  }

  /**
   * Takes the profile lock (a busy profile rejects with pi-optchat's ProfileBusyError) and loads its memory, as
   * pi-optchat's controller does (turn.ts): refused lines are escalated with bot-dm from the bot's chat (its
   * PASEO_AGENT_ID), none without one.
   */
  static async open(bot: string, dir: string, opts: CcEngineOptions = {}): Promise<CcEngine> {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let engine: CcEngine | undefined;
    // The memory may start a summary while it opens (one a restart left pending), before the engine exists: it
    // waits for the engine; if the engine is never made, it fails as any summary does and is retried.
    let made!: { resolve: (e: CcEngine) => void; reject: (e: Error) => void };
    const ready = new Promise<CcEngine>((resolve, reject) => (made = { resolve, reject }));
    ready.catch(() => {});
    const env = () => opts.env ?? process.env;
    const turns = await Turns.open(dir, `DinoBot Claude Code bot ${bot} (pid ${process.pid})`, () => ({
      compress: async (input, signal) => (engine ?? (await ready)).compress(input, signal),
      warn: (s) => (engine ? engine.warn(s) : opts.warn?.(s)),
      env,
      send: sendWith(env),
      parallel: opts.parallel ?? 4,
    }));
    try {
      engine = new CcEngine(bot, dir, turns, opts);
      made.resolve(engine);
      return engine;
    } catch (error) {
      made.reject(error as Error);
      await turns.close();
      throw error;
    }
  }

  /**
   * The model and effort the TUI runs on, from the chat (the app's picker): the inbox mod's turn.step hook asks /run
   * at each main-loop step, so a switch applies from the next step, with no restart (unset: the TUI's own).
   */
  setRun(run: { model?: string; effort?: string }) {
    this.bridge.setRun(run);
  }

  /** The TUI to type into (the provider sets it once it knows the bot's herdr agent), or the SDK session to send to. */
  setDelivery(delivery: CcDelivery | undefined) {
    this.bridge.setDelivery(delivery);
  }

  /** Types the next item, or follows up the one typed. One at a time; the engine's own timer calls it. */
  pump(): Promise<void> {
    return this.bridge.pump();
  }

  /**
   * Nothing given to the TUI is unfinished: no turn running or due to compact, nothing typed and unacknowledged, no
   * submitted item waiting for its turn's log. Items still queued may wait: a fresh TUI gets them. (launch.ts restarts
   * a TUI on older bot code only then.)
   */
  quiet(now = Date.now()) {
    return this.idle(now) && !this.bridge.typing && !this.items.some((i) => i.state === "delivering" || i.state === "submitted");
  }

  /** The mods' calls (CcHost routes them here). */
  handle(method: string, path: string, query: URLSearchParams, body: any): Promise<{ status: number; json: unknown }> {
    return this.bridge.handle(method, path, query, body);
  }

  protected override wake() {
    void this.bridge.pump();
  }
  protected override stopping() {
    // The SDK runtime's Claude Code ends with the daemon, and its turn with it (a TUI goes on with its own).
    if (this.opts.delivery?.selfAck?.()) this.recoverInbox();
    this.bridge.stop();
  }
}

/**
 * The engines' loopback HTTP server: `/b/<bot>/<route>` with `authorization: Bearer <the bot's token>`. Each bot's
 * `{url, token}` goes to `<stateDir>/<bot>/engine.json` (0600), which its mods read; a new daemon (new port) rewrites it.
 */
export class CcHost {
  private server: Server | null = null;
  private port = 0;
  readonly engines = new Map<string, CcEngine>();
  /** The plugin stops: no engine opens any more, so none keeps a profile from the next instance. */
  private shut = false;

  /**
   * `release`: asks another engine host to let a bot's profile go before this one opens it (a bot switched from
   * Antigravity to Claude Code: the profile lock has one holder).
   */
  constructor(
    readonly stateDir: string,
    private readonly release: (bot: string) => Promise<void> = async () => {},
  ) {}

  private async listen(): Promise<number> {
    if (this.server) return this.port;
    const server = createServer((req, res) => void this.serve(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    server.unref();
    this.server = server;
    this.port = (server.address() as { port: number }).port;
    return this.port;
  }

  botDir(bot: string) {
    return join(this.stateDir, bot);
  }

  /** The bot's engine, opened (lock taken) on first use; engine.json written for its mods. */
  async engine(bot: string, profileDir: string, opts: CcEngineOptions = {}): Promise<CcEngine> {
    let engine = this.engines.get(bot);
    // A closing engine is never handed out (close drops it first; this is the guard).
    if (engine && !engine.closed) {
      if (opts.env) engine.setEnv(opts.env);
      return engine;
    }
    const stopping = () => new Error("the bots plugin is stopping");
    if (this.shut) throw stopping();
    const port = await this.listen();
    await this.release(bot);
    engine = await CcEngine.open(bot, profileDir, opts);
    if (this.shut) {
      await engine.close();
      this.server?.close();
      this.server = null;
      throw stopping();
    }
    this.engines.set(bot, engine);
    const dir = this.botDir(bot);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, "engine.json");
    writeFileSync(`${file}.tmp`, JSON.stringify({ url: `http://127.0.0.1:${port}/b/${bot}`, token: engine.token }) + "\n", { mode: 0o600 });
    chmodSync(`${file}.tmp`, 0o600);
    renameSync(`${file}.tmp`, file);
    return engine;
  }

  private async serve(req: IncomingMessage, res: import("node:http").ServerResponse) {
    const send = (status: number, json: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(json));
    };
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const m = /^\/b\/([^/]+)(\/.*)$/.exec(url.pathname);
      const engine = m ? this.engines.get(decodeURIComponent(m[1]!)) : undefined;
      if (!m || !engine) return send(404, { error: "no such bot" });
      const given = Buffer.from(String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
      const want = Buffer.from(engine.token);
      if (given.length !== want.length || !timingSafeEqual(given, want)) return send(401, { error: "bad token" });
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 32 * 1024 * 1024) return send(413, { error: "too large" });
      }
      const r = await engine.handle(req.method ?? "GET", m[2]!, url.searchParams, raw ? JSON.parse(raw) : {});
      send(r.status, r.json);
    } catch (error) {
      send(500, { error: String((error as Error).message ?? error) });
    }
  }

  /** Lets the bot's profile go when its engine has nothing unfinished (an engine switch); throws while it has. */
  async releaseIdle(bot: string) {
    const engine = this.engines.get(bot);
    if (!engine) return;
    if (!engine.quiet() || engine.queued > 0) throw new Error(`${bot} is busy on Claude Code; try again after its turn.`);
    await this.close(bot);
  }

  /** The plugin stops: closes every engine, and none opens any more. */
  async stop() {
    this.shut = true;
    await this.close();
  }

  async close(bot?: string) {
    const bots = bot ? [bot] : [...this.engines.keys()];
    const close = async (b: string) => {
      // Out of the map before it closes: an open asked meanwhile gets a new engine, never the closing one.
      const engine = this.engines.get(b);
      this.engines.delete(b);
      await engine?.close();
    };
    await Promise.all(bots.map(close));
    if (!bot) {
      this.server?.close();
      this.server = null;
    }
  }
}
