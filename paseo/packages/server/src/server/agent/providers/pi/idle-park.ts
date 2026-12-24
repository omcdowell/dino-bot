import type {
  AgentMode,
  AgentPermissionRequest,
  AgentPermissionResponse,
  AgentPermissionResult,
  AgentPersistenceHandle,
  AgentPromptInput,
  AgentProviderNotice,
  AgentRunOptions,
  AgentRunResult,
  AgentRuntimeInfo,
  AgentSession,
  AgentSlashCommand,
  AgentStreamEvent,
  AgentUsageSession,
  SteerActiveTurnOptions,
  SteerResult,
} from "../../agent-sdk-types.js";
import { botHistoryMethods, type BotHistory } from "./bot-history.js";

/**
 * Engine idle-stop for pi (DinoBot R14). A pi agent idle for DINOBOT_ENGINE_IDLE_MINUTES (default 15; `never`, `off`
 * or `0`: never, the rollback) has its pi process closed while the agent stays loaded and open in the app. The next
 * call that needs pi resumes the same native session file (the provider's resumeSession), so the history, the model,
 * the thinking level and OptChat's memory are as they were. The bots plugin's engines read the same setting
 * (plugins/bots/server/engine/idle.ts).
 */
export const ENGINE_IDLE_ENV = "DINOBOT_ENGINE_IDLE_MINUTES";
const DEFAULT_IDLE_MINUTES = 15;

export function engineIdleMs(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = (env[ENGINE_IDLE_ENV] ?? "").trim().toLowerCase();
  if (!raw) return DEFAULT_IDLE_MINUTES * 60_000;
  if (raw === "never" || raw === "off" || raw === "no" || raw === "false") return null;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes < 0) return DEFAULT_IDLE_MINUTES * 60_000;
  return minutes === 0 ? null : Math.round(minutes * 60_000);
}

/** A pi session that can say whether nothing is under way in it (agent.ts PiRpcAgentSession.idleNow). */
export interface ParkableSession extends AgentSession {
  idleNow(): Promise<boolean>;
}

export interface IdleParkOptions {
  idleMs: number;
  /** Opens the same native session again (the provider's resumeSession with the parked session's handle). */
  resume: (handle: AgentPersistenceHandle) => Promise<ParkableSession>;
  /** A bot's chat replays the bot's log, which needs no pi process. */
  botHistory?: BotHistory | null;
  onPark?: (handle: AgentPersistenceHandle) => void;
  onWake?: (handle: AgentPersistenceHandle) => void;
}

type IdleParkState =
  | { status: "live"; inner: ParkableSession }
  | { status: "parking"; inner: ParkableSession; done: Promise<void> }
  | { status: "parked"; handle: AgentPersistenceHandle }
  | { status: "waking"; handle: AgentPersistenceHandle; done: Promise<ParkableSession> }
  | { status: "closed" };

const TURN_END_EVENTS = new Set(["turn_completed", "turn_failed", "turn_canceled"]);

/**
 * The agent's session as the manager sees it: every call goes to the live pi session; while parked, what can be
 * answered from the last one is (id, persistence, runtime info, modes, commands), and anything else resumes pi first.
 */
export class IdleParkedSession implements AgentSession {
  readonly provider: AgentSession["provider"];
  readonly capabilities: AgentSession["capabilities"];
  readonly initialTimeline: AgentSession["initialTimeline"];
  private state: IdleParkState;
  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();
  private unsubscribeInner: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private calls = 0;
  private turnRunning = false;
  private last: {
    id: string | null;
    features: AgentSession["features"];
    persistence: AgentPersistenceHandle | null;
    runtimeInfo: AgentRuntimeInfo | null;
    modes: AgentMode[] | null;
    currentMode: string | null | undefined;
    commands: AgentSlashCommand[] | null;
    usage: AgentUsageSession | null;
  };

  constructor(
    inner: ParkableSession,
    private readonly options: IdleParkOptions,
  ) {
    this.provider = inner.provider;
    this.capabilities = inner.capabilities;
    this.initialTimeline = inner.initialTimeline;
    this.state = { status: "live", inner };
    this.last = {
      id: inner.id,
      features: inner.features,
      persistence: null,
      runtimeInfo: null,
      modes: null,
      currentMode: undefined,
      commands: null,
      usage: null,
    };
    this.attach(inner);
    if (options.botHistory) Object.assign(this, botHistoryMethods(options.botHistory));
  }

  get id(): string | null {
    return this.state.status === "live" ? this.state.inner.id : this.last.id;
  }

  get features(): AgentSession["features"] {
    return this.state.status === "live" ? this.state.inner.features : this.last.features;
  }

  /** Whether pi's process is closed for idleness now (tests, logs). */
  get parked(): boolean {
    return this.state.status === "parked";
  }

  usageSession(): AgentUsageSession | null {
    if (this.state.status === "closed") return null;
    if (this.state.status === "live") this.last.usage = this.state.inner.usageSession?.() ?? null;
    return this.last.usage;
  }

  run(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<AgentRunResult> {
    return this.call((s) => s.run(prompt, options));
  }

  startTurn(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<{ turnId: string }> {
    return this.call((s) => s.startTurn(prompt, options));
  }

  async steerActiveTurn(
    prompt: AgentPromptInput,
    options: SteerActiveTurnOptions,
  ): Promise<SteerResult> {
    // A parked pi runs no turn to steer into.
    if (this.state.status === "parked") return { status: "unavailable" } as SteerResult;
    return this.call(
      (s) =>
        s.steerActiveTurn?.(prompt, options) ??
        Promise.resolve({ status: "unavailable" } as SteerResult),
    );
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
    const logged = await this.options.botHistory?.replay(this.provider);
    if (logged) {
      yield* logged;
      return;
    }
    const inner = await this.live();
    this.calls++;
    try {
      yield* inner.streamHistory();
    } finally {
      this.settled();
    }
  }

  async getRuntimeInfo(): Promise<AgentRuntimeInfo> {
    if (this.state.status !== "live" && this.last.runtimeInfo) return this.last.runtimeInfo;
    const info = await this.call((s) => s.getRuntimeInfo());
    this.last.runtimeInfo = info;
    return info;
  }

  async getAvailableModes(): Promise<AgentMode[]> {
    if (this.state.status !== "live" && this.last.modes) return this.last.modes;
    const modes = await this.call((s) => s.getAvailableModes());
    this.last.modes = modes;
    return modes;
  }

  async getCurrentMode(): Promise<string | null> {
    if (this.state.status !== "live" && this.last.currentMode !== undefined)
      return this.last.currentMode;
    const mode = await this.call((s) => s.getCurrentMode());
    this.last.currentMode = mode;
    return mode;
  }

  setMode(modeId: string): Promise<void | AgentProviderNotice> {
    this.last.currentMode = undefined;
    this.last.runtimeInfo = null;
    return this.call((s) => s.setMode(modeId));
  }

  getPendingPermissions(): AgentPermissionRequest[] {
    return this.state.status === "live" ? this.state.inner.getPendingPermissions() : [];
  }

  respondToPermission(
    requestId: string,
    response: AgentPermissionResponse,
  ): Promise<AgentPermissionResult | void> {
    return this.call((s) => s.respondToPermission(requestId, response));
  }

  describePersistence(): AgentPersistenceHandle | null {
    if (this.state.status === "live" || this.state.status === "parking") {
      this.last.persistence = this.state.inner.describePersistence() ?? this.last.persistence;
    }
    return this.last.persistence;
  }

  async interrupt(): Promise<void> {
    // Nothing runs in a parked pi.
    if (this.state.status === "parked" || this.state.status === "closed") return;
    await this.call((s) => s.interrupt());
  }

  async close(): Promise<void> {
    const state = this.state;
    this.state = { status: "closed" };
    this.disarm();
    this.unsubscribeInner?.();
    this.unsubscribeInner = null;
    if (state.status === "live") await state.inner.close();
    else if (state.status === "parking") await state.done;
    else if (state.status === "waking") {
      const inner = await state.done.catch(() => null);
      await inner?.close();
    }
  }

  async listCommands(): Promise<AgentSlashCommand[]> {
    if (this.state.status !== "live" && this.last.commands) return this.last.commands;
    const commands = await this.call((s) => s.listCommands?.() ?? Promise.resolve([]));
    this.last.commands = commands;
    return commands;
  }

  setModel(modelId: string | null): Promise<void> {
    this.last.runtimeInfo = null;
    return this.call((s) => s.setModel?.(modelId) ?? Promise.resolve());
  }

  setThinkingOption(thinkingOptionId: string | null): Promise<void | AgentProviderNotice> {
    this.last.runtimeInfo = null;
    return this.call((s) => s.setThinkingOption?.(thinkingOptionId) ?? Promise.resolve());
  }

  setFeature(featureId: string, value: unknown): Promise<void> {
    return this.call((s) => s.setFeature?.(featureId, value) ?? Promise.resolve());
  }

  revertConversation(input: { messageId: string }): Promise<void> {
    return this.call((s) => s.revertConversation?.(input) ?? Promise.resolve());
  }

  revertFiles(input: { messageId: string }): Promise<void> {
    return this.call((s) => s.revertFiles?.(input) ?? Promise.resolve());
  }

  revertBoth(input: { messageId: string }): Promise<void> {
    return this.call((s) => s.revertBoth?.(input) ?? Promise.resolve());
  }

  tryHandleOutOfBand(
    prompt: AgentPromptInput,
  ): { run(ctx: { emit: (event: AgentStreamEvent) => void }): Promise<void> } | null {
    if (this.state.status === "live") {
      this.touch();
      return this.state.inner.tryHandleOutOfBand?.(prompt) ?? null;
    }
    // Parked: whether it is a command of pi's own (/compact) is known without pi; pi is resumed to run it.
    if (typeof prompt !== "string" || !/^\/(compact|autocompact)(\s|$)/i.test(prompt.trim()))
      return null;
    return {
      run: async (ctx) => {
        const handler = await this.call(async (s) => s.tryHandleOutOfBand?.(prompt) ?? null);
        if (handler) await this.call(() => handler.run(ctx));
      },
    };
  }

  /** Parks now if pi is idle (the timer's work; tests call it). -> whether pi's process was closed. */
  async parkIfIdle(): Promise<boolean> {
    this.disarm();
    const state = this.state;
    if (state.status !== "live" || this.calls > 0 || this.turnRunning) return false;
    const idle = await state.inner.idleNow().catch(() => false);
    if (this.state !== state || this.calls > 0 || this.turnRunning || !idle) {
      if (this.state === state) this.arm();
      return false;
    }
    const handle = state.inner.describePersistence();
    if (!handle) return false;
    this.last.persistence = handle;
    this.last.id = state.inner.id;
    this.last.features = state.inner.features;
    this.last.usage = state.inner.usageSession?.() ?? this.last.usage;
    if (!this.last.commands)
      this.last.commands = (await state.inner.listCommands?.().catch(() => null)) ?? null;
    if (this.state !== state || this.calls > 0) return false;
    this.unsubscribeInner?.();
    this.unsubscribeInner = null;
    const done = state.inner.close().catch(() => undefined);
    this.state = { status: "parking", inner: state.inner, done };
    await done;
    if (this.state.status === "parking") this.state = { status: "parked", handle };
    this.options.onPark?.(handle);
    return true;
  }

  private attach(inner: ParkableSession): void {
    this.unsubscribeInner?.();
    this.unsubscribeInner = inner.subscribe((event) => {
      if (event.type === "turn_started") this.turnRunning = true;
      else if (TURN_END_EVENTS.has(event.type)) this.turnRunning = false;
      this.touch();
      for (const subscriber of this.subscribers) subscriber(event);
    });
    this.touch();
  }

  /** The live pi session, resumed first if it was parked. */
  private async live(): Promise<ParkableSession> {
    for (;;) {
      const state = this.state;
      if (state.status === "live") return state.inner;
      if (state.status === "closed") throw new Error("Pi session closed");
      if (state.status === "parking") {
        await state.done;
        continue;
      }
      if (state.status === "waking") return state.done;
      const done = this.options.resume(state.handle).then(
        (inner) => {
          if (this.state.status !== "waking" || this.state.done !== done) {
            void inner.close();
            throw new Error("Pi session closed");
          }
          this.state = { status: "live", inner };
          this.last.id = inner.id;
          this.attach(inner);
          this.options.onWake?.(state.handle);
          return inner;
        },
        (error: unknown) => {
          if (this.state.status === "waking" && this.state.done === done) this.state = state;
          throw error;
        },
      );
      this.state = { status: "waking", handle: state.handle, done };
      return done;
    }
  }

  private async call<T>(work: (inner: ParkableSession) => Promise<T>): Promise<T> {
    this.calls++;
    this.disarm();
    try {
      return await work(await this.live());
    } finally {
      this.settled();
    }
  }

  private settled(): void {
    this.calls--;
    this.touch();
  }

  private touch(): void {
    if (this.state.status !== "live") return;
    this.arm();
  }

  private arm(): void {
    this.disarm();
    this.timer = setTimeout(() => void this.parkIfIdle(), this.options.idleMs);
    this.timer.unref?.();
  }

  private disarm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
