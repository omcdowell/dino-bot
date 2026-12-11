/**
 * Reconnect timing (measurement only). One record per reconnect, keyed by an id that every phase
 * of that reconnect carries, so nothing is matched by time afterwards.
 *
 * Phases, in ms from the trigger (monotonic clock; the wall clock is kept once, as `at`):
 *   dead     the old socket was declared dead (negative: it died before the trigger)
 *   attempt  the first connect attempt of this reconnect started (a race socket counts)
 *   ws       the WebSocket of the attempt that got through opened (TCP + upgrade)
 *   e2ee     that socket's encrypted channel opened (equal to ws without E2EE)
 *   hello    the daemon's server_info arrived: the session is up
 *   data     the first session message after that
 *   ui       the app said the screen is usable (the open chats caught up)
 *   verify   a socket that was kept answered its verify ping (outcome "kept")
 *
 * Every method is synchronous and cheap: the client calls them on its connect path. Records go
 * out through `emit` once finished; storing them is the caller's business.
 */

export type ReconnectTrigger =
  /** The app came to the front. */
  | "foreground"
  /** The phone's network came back or changed path. */
  | "network"
  /** The computer woke (desktop). */
  | "resume"
  /** The socket closed or failed its liveness check with no trigger from the OS. */
  | "drop"
  /** The first connect after the app started. */
  | "launch"
  /** The app moved to another address of the same host. */
  | "switch";

export type ReconnectOutcome =
  /** Reached hello. */
  | "ok"
  /** The socket that was there answered; nothing reconnected. */
  | "kept"
  /** Gave up: reconnecting was turned off (auth, policy) or it ran too long. */
  | "failed"
  /** A later trigger took over (the app went to the back and came again), or the client closed. */
  | "superseded";

export type ReconnectPhase =
  | "dead"
  | "attempt"
  | "ws"
  | "e2ee"
  | "hello"
  | "data"
  | "ui"
  | "verify";

export interface ReconnectTry {
  /** Start, ms from the trigger. */
  s: number;
  /** Socket opened / encrypted channel opened, ms from the trigger. */
  ws?: number;
  o?: number;
  /** A race's second socket. */
  race?: true;
  /** How it ended when it did not reach hello. */
  end?: string;
}

export interface ReconnectTimingRecord {
  v: 1;
  id: string;
  trigger: ReconnectTrigger;
  /** Wall clock at the trigger (ISO). */
  at: string;
  outcome: ReconnectOutcome;
  ph: Partial<Record<ReconnectPhase, number>>;
  /** Triggers that came during this reconnect and did not start a new one. */
  also?: Array<{ k: ReconnectTrigger; t: number }>;
  transport: string;
  e2ee: boolean;
  /** Connect attempts (a race socket that was adopted counts once). */
  attempts: number;
  /** Second sockets started beside a socket that was still there. */
  races: number;
  /** Time spent waiting on reconnect backoff timers. */
  backoffMs: number;
  /** What declared the old socket dead (the client's event name). */
  deadBy?: string;
  /** The last error before hello, if any. */
  err?: string;
  tries: ReconnectTry[];
  /** Chats open on screen when `ui` was taken. */
  uiChats?: number;
  /** Set by the app: version, build, platform. */
  app?: Record<string, string | null>;
}

export interface ReconnectTimingOptions {
  emit: (record: ReconnectTimingRecord) => void;
  now?: () => number;
  wallNow?: () => number;
  newId?: () => string;
  /** Called at hello; the app then reports `uiUsable` when its screen is ready. */
  onAwaitUi?: () => void;
  /** After hello, how long to wait for `uiUsable` before the record goes without it. */
  uiWaitMs?: number;
  /** A reconnect still open after this long is closed as failed at the next event. */
  maxOpenMs?: number;
  app?: Record<string, string | null>;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** One socket the client built (a connect attempt or a race's second socket). */
export interface ReconnectSocketTiming {
  readonly createdAt: number;
  readonly race: boolean;
  wsOpenAt: number | null;
  openAt: number | null;
  /** Raw socket open (before E2EE). */
  wsOpen(): void;
  /** The transport the client listens on opened (after E2EE). */
  opened(): void;
}

interface Episode {
  id: string;
  trigger: ReconnectTrigger;
  startedAt: number;
  wallAt: number;
  deadAt: number | null;
  deadBy: string | null;
  firstAttemptAt: number | null;
  sockets: SocketTiming[];
  current: SocketTiming | null;
  helloAt: number | null;
  dataAt: number | null;
  uiAt: number | null;
  verifyAt: number | null;
  uiChats: number | null;
  attempts: number;
  races: number;
  backoffMs: number;
  /** A trigger while connected: waiting to see whether the socket is fine. */
  verifying: boolean;
  also: Array<{ k: ReconnectTrigger; at: number }>;
  err: string | null;
  uiTimer: unknown;
}

const DEFAULT_UI_WAIT_MS = 30_000;
const DEFAULT_MAX_OPEN_MS = 10 * 60_000;
const MAX_TRIES = 12;
const MAX_ALSO = 8;

class SocketTiming implements ReconnectSocketTiming {
  wsOpenAt: number | null = null;
  openAt: number | null = null;
  end: string | null = null;
  constructor(
    private readonly now: () => number,
    readonly createdAt: number,
    readonly race: boolean,
  ) {}
  wsOpen(): void {
    this.wsOpenAt ??= this.now();
  }
  opened(): void {
    this.openAt ??= this.now();
    this.wsOpenAt ??= this.openAt;
  }
}

function defaultNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function defaultId(): string {
  const random =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${Date.now().toString(36)}-${random}`;
}

/** A reconnect cut short by close(): up already, a kept socket, or superseded. */
function closedOutcome(ep: { helloAt: number | null; verifying: boolean }): ReconnectOutcome {
  if (ep.helloAt !== null) return "ok";
  return ep.verifying ? "kept" : "superseded";
}

/** The client's connection status, as far as the recorder needs it. */
export type ReconnectClientStatus = "connected" | "connecting" | "other";

export class ReconnectTiming {
  private episode: Episode | null = null;
  private armedAt: number | null = null;
  private pendingKind: ReconnectTrigger | null = null;
  private pendingAt: number | null = null;
  private transportValue = "direct";
  private e2eeValue = false;
  private readonly now: () => number;
  private readonly wallNow: () => number;
  private readonly newId: () => string;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly options: ReconnectTimingOptions) {
    this.now = options.now ?? defaultNow;
    this.wallNow = options.wallNow ?? Date.now;
    this.newId = options.newId ?? defaultId;
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer =
      options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /** The id of the reconnect in progress (null when there is none). */
  get currentId(): string | null {
    return this.episode?.id ?? null;
  }

  /** Whether hello came and the app's `uiUsable` is still awaited. */
  get awaitingUi(): boolean {
    return this.episode !== null && this.episode.helloAt !== null && this.episode.uiAt === null;
  }

  /** The transport the next records name ("direct", "direct-tailnet", "relay", …). */
  setTransport(transport: string, e2ee?: boolean): void {
    this.transportValue = transport;
    if (e2ee !== undefined) this.e2eeValue = e2ee;
  }

  /** Whether the client runs the encrypted channel (the client sets this when attached). */
  setE2ee(e2ee: boolean): void {
    this.e2eeValue = e2ee;
  }

  /**
   * The next reconnect that starts with no OS trigger is of this kind and, when `at` is given,
   * counts from then (the app's start for "launch").
   */
  expect(kind: ReconnectTrigger, at?: number): void {
    this.pendingKind = kind;
    this.pendingAt = at ?? null;
  }

  /** The OS gave a reason to check the connection (ensureConnected with a trigger). */
  trigger(kind: ReconnectTrigger, status: ReconnectClientStatus): void {
    const now = this.now();
    this.expireStale(now);
    const ep = this.episode;
    if (!ep) {
      const started = this.start(kind, now);
      started.verifying = status === "connected";
      return;
    }
    if (ep.helloAt !== null) {
      // The last reconnect is up and waiting for its screen; this is a new event.
      this.finish("ok");
      const started = this.start(kind, now);
      started.verifying = status === "connected";
      return;
    }
    if (kind === "foreground") {
      // The app was at the back while this reconnect ran and is in front again: the user's wait
      // starts here. The old record ends; the socket work in flight carries over.
      const carried = ep;
      this.finish("superseded");
      const next = this.start(kind, now);
      next.verifying = status === "connected";
      next.deadAt = carried.deadAt;
      next.deadBy = carried.deadBy;
      if (carried.current && carried.current.end === null) {
        next.current = carried.current;
        next.sockets.push(carried.current);
        next.firstAttemptAt = carried.current.createdAt;
        next.attempts = 1;
      }
      return;
    }
    if (ep.also.length < MAX_ALSO) ep.also.push({ k: kind, at: now });
  }

  /** connect() was called (the first connect of a client). */
  connectCalled(): void {
    if (this.episode) return;
    this.start(this.pendingKind ?? "launch", this.now());
  }

  /**
   * The client adopted a socket that is already connected (the app's probe client). Counts as
   * hello for a pending "launch" or "switch".
   */
  adoptedConnected(): void {
    const now = this.now();
    if (this.episode) this.finish(this.episode.helloAt !== null ? "ok" : "superseded");
    const ep = this.start(this.pendingKind ?? "switch", now);
    this.markHello(ep, now);
  }

  /**
   * The current socket was declared dead or an attempt failed (the client's scheduleReconnect).
   * `wasConnected`: the session was up until now.
   */
  dropped(event: string, reason: string | null, wasConnected: boolean): void {
    const now = this.now();
    this.expireStale(now);
    let ep = this.episode;
    if (ep && ep.helloAt !== null) {
      this.finish("ok");
      ep = null;
    }
    if (!ep) {
      ep = this.start("drop", now);
    }
    ep.verifying = false;
    if (ep.deadAt === null && (wasConnected || ep.attempts === 0)) {
      ep.deadAt = now;
      ep.deadBy = event;
    } else if (ep.current && ep.current.end === null) {
      ep.current.end = event;
    }
    if (reason) ep.err = reason.slice(0, 120);
  }

  /** A reconnect timer was armed. */
  backoffArmed(): void {
    this.armedAt = this.now();
  }

  /** A socket is being built. Hand the result to `attemptStarted` (or keep it for a race). */
  socket(race: boolean): ReconnectSocketTiming {
    return new SocketTiming(this.now, this.now(), race);
  }

  /** attemptConnect began with this socket (fresh, or a race socket that was adopted). */
  attemptStarted(socket: ReconnectSocketTiming | null): void {
    const now = this.now();
    this.expireStale(now);
    const ep = this.episode ?? this.start(this.pendingKind ?? "drop", now);
    if (this.armedAt !== null) {
      ep.backoffMs += Math.max(0, now - this.armedAt);
      this.armedAt = null;
    }
    if (ep.current && ep.current !== socket && ep.current.end === null) {
      ep.current.end = "replaced";
    }
    ep.attempts += 1;
    if (socket instanceof SocketTiming) {
      ep.current = socket;
      if (!ep.sockets.includes(socket)) ep.sockets.push(socket);
      ep.firstAttemptAt ??= socket.createdAt;
    } else {
      ep.firstAttemptAt ??= now;
    }
  }

  /** A second socket started beside the current one (connection race). */
  raceStarted(socket: ReconnectSocketTiming): void {
    const ep = this.episode;
    if (!ep || !(socket instanceof SocketTiming)) return;
    ep.races += 1;
    if (!ep.sockets.includes(socket)) ep.sockets.push(socket);
  }

  /** The race's second socket was closed unused. */
  raceDropped(socket: ReconnectSocketTiming, outcome: string): void {
    if (socket instanceof SocketTiming && socket.end === null) socket.end = outcome;
  }

  /** The socket that was there answered its verify ping. */
  verified(): void {
    const ep = this.episode;
    if (!ep || !ep.verifying || ep.helloAt !== null) return;
    ep.verifyAt = this.now();
    this.finish("kept");
  }

  /** server_info arrived on the current socket. */
  helloDone(): void {
    const now = this.now();
    const ep = this.episode ?? this.start(this.pendingKind ?? "drop", now);
    this.markHello(ep, now);
  }

  /** A session message arrived (only the first after hello is kept). */
  dataReceived(): void {
    const ep = this.episode;
    if (!ep || ep.helloAt === null || ep.dataAt !== null) return;
    ep.dataAt = this.now();
  }

  /** The app's screen is usable again; `chats` = chats on screen that had to catch up. */
  uiUsable(chats: number): void {
    const ep = this.episode;
    if (!ep || ep.helloAt === null || ep.uiAt !== null) return;
    ep.uiAt = this.now();
    ep.uiChats = chats;
    this.finish("ok");
  }

  /** Reconnecting was turned off (auth failure, policy) before hello. */
  failed(reason: string | null): void {
    const ep = this.episode;
    if (!ep || ep.helloAt !== null) return;
    if (reason) ep.err = reason.slice(0, 120);
    this.finish("failed");
  }

  /** The client closed: a reconnect in progress is superseded (a finished one goes out as ok). */
  closed(): void {
    const ep = this.episode;
    if (!ep) return;
    this.finish(closedOutcome(ep));
  }

  private markHello(ep: Episode, now: number): void {
    ep.helloAt = now;
    ep.verifying = false;
    if (ep.uiTimer !== null) this.clearTimer(ep.uiTimer);
    ep.uiTimer = this.setTimer(() => {
      ep.uiTimer = null;
      if (this.episode === ep) this.finish("ok");
    }, this.options.uiWaitMs ?? DEFAULT_UI_WAIT_MS);
    this.options.onAwaitUi?.();
  }

  private start(kind: ReconnectTrigger, now: number): Episode {
    const pendingAt = this.pendingKind === kind ? this.pendingAt : null;
    if (this.pendingKind === kind) {
      this.pendingKind = null;
      this.pendingAt = null;
    }
    const startedAt = pendingAt !== null && pendingAt <= now ? pendingAt : now;
    const ep: Episode = {
      id: this.newId(),
      trigger: kind,
      startedAt,
      wallAt: this.wallNow() - (now - startedAt),
      deadAt: null,
      deadBy: null,
      firstAttemptAt: null,
      sockets: [],
      current: null,
      helloAt: null,
      dataAt: null,
      uiAt: null,
      verifyAt: null,
      uiChats: null,
      attempts: 0,
      races: 0,
      backoffMs: 0,
      verifying: false,
      also: [],
      err: null,
      uiTimer: null,
    };
    this.episode = ep;
    return ep;
  }

  private expireStale(now: number): void {
    const ep = this.episode;
    if (!ep || ep.helloAt !== null) return;
    if (now - ep.startedAt > (this.options.maxOpenMs ?? DEFAULT_MAX_OPEN_MS)) {
      ep.err ??= "Still not connected";
      this.finish("failed");
    }
  }

  private finish(outcome: ReconnectOutcome): void {
    const ep = this.episode;
    if (!ep) return;
    this.episode = null;
    if (ep.uiTimer !== null) {
      this.clearTimer(ep.uiTimer);
      ep.uiTimer = null;
    }
    const rel = (at: number | null): number | undefined =>
      at === null ? undefined : Math.round(at - ep.startedAt);
    const ph: Partial<Record<ReconnectPhase, number>> = {};
    const put = (phase: ReconnectPhase, at: number | null) => {
      const value = rel(at);
      if (value !== undefined) ph[phase] = value;
    };
    put("dead", ep.deadAt);
    put("attempt", ep.firstAttemptAt);
    const won = ep.helloAt !== null ? ep.current : null;
    put("ws", won?.wsOpenAt ?? null);
    put("e2ee", won?.openAt ?? null);
    put("hello", ep.helloAt);
    put("data", ep.dataAt);
    put("ui", ep.uiAt);
    put("verify", ep.verifyAt);
    const tries: ReconnectTry[] = ep.sockets.slice(-MAX_TRIES).map((socket) => {
      const entry: ReconnectTry = { s: rel(socket.createdAt) ?? 0 };
      const ws = rel(socket.wsOpenAt);
      const o = rel(socket.openAt);
      if (ws !== undefined) entry.ws = ws;
      if (o !== undefined) entry.o = o;
      if (socket.race) entry.race = true;
      if (socket.end !== null) entry.end = socket.end;
      return entry;
    });
    const record: ReconnectTimingRecord = {
      v: 1,
      id: ep.id,
      trigger: ep.trigger,
      at: new Date(ep.wallAt).toISOString(),
      outcome,
      ph,
      transport: this.transportValue,
      e2ee: this.e2eeValue,
      attempts: ep.attempts,
      races: ep.races,
      backoffMs: Math.round(ep.backoffMs),
      tries,
    };
    if (ep.also.length > 0) {
      record.also = ep.also.map((entry) => ({ k: entry.k, t: rel(entry.at) ?? 0 }));
    }
    if (ep.deadBy) record.deadBy = ep.deadBy;
    if (ep.err && outcome !== "kept") record.err = ep.err;
    if (ep.uiChats !== null) record.uiChats = ep.uiChats;
    if (this.options.app) record.app = this.options.app;
    try {
      this.options.emit(record);
    } catch {
      // Measurement never breaks the connection.
    }
  }
}
