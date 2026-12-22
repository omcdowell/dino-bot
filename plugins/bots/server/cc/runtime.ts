/**
 * Which runtime runs each bot's Claude Code (launch.ts ccRuntimeFor: `cc.runtime` in .bot.json, else
 * DINOBOT_CC_RUNTIME, else "sdk"): the TUI in herdr (launch.ts CcLauncher) or the daemon's Claude Agent SDK session
 * (sdk-runtime.ts SdkRuntime). The provider and the engine see one launcher and one delivery; this routes each call to
 * the runtime the bot runs on now. Never both at once: a TUI still running when its bot moves to the SDK (a rollback
 * undone, a TUI from before this daemon) is closed first, once no turn can be cut off; until then the TUI keeps it.
 * Rollback: DINOBOT_CC_RUNTIME=tui (or cc.runtime per bot) and one daemon restart (the SDK sessions end with it).
 */
import type { CcDelivery, CcDeliveryEvent } from "./deliver";
import { ccRuntimeFor, type CcEnsureOpts, type CcLauncher, type CcRuntime } from "./launch";
import type { SdkRuntime } from "./sdk-runtime";

/** The answer to a tool call waiting for permission (the app's Allow / Deny). */
export type CcPermissionAnswer = { behavior: "allow" | "deny"; message?: string; updatedInput?: Record<string, unknown> };

/** What the provider needs of a bot's Claude Code (provider.ts deps.launcher). */
export interface CcLaunch {
  ensure(bot: string, opts: CcEnsureOpts): Promise<void>;
  interrupt(bot: string): Promise<void>;
  delivery?(bot: string): CcDelivery;
  /** The owner's answer to a waiting tool call (SDK runtime). -> false when nothing waits under that id. */
  answer?(bot: string, id: string, response: CcPermissionAnswer): boolean;
  /** The runtime the bot runs on now (null: not started by this daemon). */
  runtimeOf?(bot: string): CcRuntime | null;
  /** Idle-stop (engine/idle.ts): stops the bot's Claude Code while it is idle. -> true when none runs now. */
  park?(bot: string): Promise<boolean>;
  /** Starts the bot's Claude Code again as its last ensure did (after a park); no-op before any ensure. */
  wake?(bot: string): Promise<void>;
}

export class CcRuntimes implements CcLaunch {
  /** The runtime each bot runs on now. */
  private readonly current = new Map<string, CcRuntime>();
  /** Each bot's last ensure: what a wake after an idle-stop starts it with. */
  private readonly last = new Map<string, CcEnsureOpts>();
  private closed = false;
  constructor(
    private readonly tui: Pick<CcLauncher, "ensure" | "interrupt" | "delivery" | "retire" | "parkTab">,
    private readonly sdk: Pick<SdkRuntime, "ensure" | "interrupt" | "delivery" | "answer" | "running" | "stop" | "park" | "close">,
    private readonly pick: (cwd: string, env: Record<string, string | undefined>) => CcRuntime = ccRuntimeFor,
  ) {}

  runtimeOf(bot: string): CcRuntime | null {
    return this.current.get(bot) ?? null;
  }

  async ensure(bot: string, opts: CcEnsureOpts): Promise<void> {
    if (this.closed) return;
    this.last.set(bot, opts);
    const want = this.pick(opts.cwd, opts.env);
    if (want === "sdk") {
      // A TUI still running: closed when quiet; while it is busy it keeps the bot.
      if (this.current.get(bot) !== "sdk" && !(await this.tui.retire(bot, opts))) {
        if (this.closed) return;
        this.current.set(bot, "tui");
        return this.tui.ensure(bot, opts);
      }
      this.current.set(bot, "sdk");
      return this.sdk.ensure(bot, opts);
    }
    if (this.sdk.running(bot)) {
      // Moved back to the TUI with no daemon restart (.bot.json edited): the SDK session ends once it is quiet.
      if (!opts.quiet?.()) return;
      opts.note?.(`cc ${bot}: moving to the TUI runtime; its SDK session ends`);
      await this.sdk.stop(bot);
    }
    this.current.set(bot, "tui");
    return this.tui.ensure(bot, opts);
  }

  async interrupt(bot: string): Promise<void> {
    return this.current.get(bot) === "sdk" ? this.sdk.interrupt(bot) : this.tui.interrupt(bot);
  }

  async park(bot: string): Promise<boolean> {
    const runtime = this.current.get(bot);
    if (!runtime) return true;
    if (runtime === "sdk") return this.sdk.park(bot);
    const opts = this.last.get(bot);
    return opts ? this.tui.parkTab(bot, opts) : false;
  }

  /**
   * The plugin stops (index.server.ts's clean-up): the SDK sessions end, their processes gone when this resolves, and
   * nothing starts any more. A bot's TUI stays: herdr runs it, and the next instance goes on with it.
   */
  async close(): Promise<void> {
    this.closed = true;
    await this.sdk.close();
  }

  async wake(bot: string): Promise<void> {
    const opts = this.last.get(bot);
    if (opts) await this.ensure(bot, opts);
  }

  answer(bot: string, id: string, response: CcPermissionAnswer): boolean {
    return this.sdk.answer(bot, id, response);
  }

  /** One delivery for the engine: each call goes to the bot's runtime of the moment (the TUI before its first ensure). */
  delivery(bot: string): CcDelivery {
    const tui = this.tui.delivery(bot);
    const sdk = this.sdk.delivery(bot);
    const on = () => (this.current.get(bot) === "sdk" ? sdk : tui);
    return {
      state: () => on().state(),
      prompt: (text, id) => on().prompt(text, id),
      clear: (text) => on().clear(text),
      sessionFile: () => on().sessionFile(),
      // The SDK's events only ever come from an SDK session.
      subscribe: (listener: (e: CcDeliveryEvent) => void) => sdk.subscribe!(listener),
      // The SDK runtime holds the inbox while the bot runs on it (it acts only for a session of its own).
      attach: (host) => sdk.attach!(host),
      selfAck: () => on() === sdk,
      flush: async () => {
        if (on() === sdk) await sdk.flush?.();
      },
      startCompaction: async () => {
        if (on() === sdk) await sdk.startCompaction?.();
      },
    };
  }
}
