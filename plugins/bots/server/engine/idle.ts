/**
 * Engine idle-stop (R14): an engine's process (a bot's Claude Code, its agy) is stopped once the bot has been idle for
 * a while, and started again by its next message. Nothing is lost: the memory (OptChat's log, view and inbox journal)
 * lives in the daemon, Claude Code's SDK session is resumed by id, and the next turn gets the memory's view. Nothing
 * shows in the app: the chat stays open and no event is sent; the next message only takes the engine's start time.
 *
 * Each engine decides whether it may stop (EngineSession.park, contract.ts): never in a turn, with a message queued,
 * a permission waiting or a background task running. This only keeps the clock.
 *
 * DINOBOT_ENGINE_IDLE_MINUTES in the daemon's env: minutes of idleness before the stop (default 15, past the model
 * provider's prompt-cache life, so the stop costs no cache); `never` (or `off`, `0`) is the rollback: engines run
 * until the daemon stops, as before. Paseo's pi provider reads the same setting (providers/pi/idle-park.ts).
 */
import type { EngineSession } from "./contract";

export const ENGINE_IDLE_ENV = "DINOBOT_ENGINE_IDLE_MINUTES";
export const DEFAULT_IDLE_MINUTES = 15;

/** The idle time before an engine stops, in ms; null: never (the rollback). */
export function engineIdleMs(env: Record<string, string | undefined> = process.env): number | null {
  const raw = (env[ENGINE_IDLE_ENV] ?? "").trim().toLowerCase();
  if (!raw) return DEFAULT_IDLE_MINUTES * 60_000;
  if (raw === "never" || raw === "off" || raw === "no" || raw === "false") return null;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes < 0) return DEFAULT_IDLE_MINUTES * 60_000;
  return minutes === 0 ? null : Math.round(minutes * 60_000);
}

interface Followed {
  park: () => Promise<boolean>;
  last: number;
  parked: boolean;
  parking: boolean;
  /** Counts touches: a park that saw a touch while it ran does not count. */
  epoch: number;
  off: () => void;
}

export interface IdleStopOptions {
  /** The idle time in ms; null: never (nothing is followed, nothing stops). */
  idleMs: number | null;
  /** The clock (tests). */
  now?: () => number;
  /** How often the engines are looked at (default a tenth of the idle time, 5 s to 1 min); 0: never by itself (tests call sweep). */
  everyMs?: number;
  /** Told once per stop (the daemon's log). */
  note?: (text: string) => void;
}

/** The clock of every followed engine: activity is any event it reports; a sweep parks those idle long enough. */
export class IdleStop {
  private readonly followed = new Map<string, Followed>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly now: () => number;
  constructor(private readonly o: IdleStopOptions) {
    this.now = o.now ?? Date.now;
  }

  get enabled(): boolean {
    return this.o.idleMs !== null;
  }

  /** Follows an engine session under `key` (a bot); one per key, the last one wins. No-op when disabled or the session cannot park. */
  follow(key: string, session: Pick<EngineSession, "on" | "park">): void {
    this.forget(key);
    if (!this.enabled || typeof session.park !== "function") return;
    const park = session.park.bind(session);
    const f: Followed = { park, last: this.now(), parked: false, parking: false, epoch: 0, off: () => {} };
    f.off = session.on(() => this.touch(key));
    this.followed.set(key, f);
    this.arm();
  }

  /** Activity on `key` (an event, a message given to it): its clock starts again and it may be parked again later. */
  touch(key: string): void {
    const f = this.followed.get(key);
    if (!f) return;
    f.last = this.now();
    f.parked = false;
    f.epoch++;
  }

  forget(key: string): void {
    const f = this.followed.get(key);
    if (!f) return;
    f.off();
    this.followed.delete(key);
    if (!this.followed.size) this.disarm();
  }

  /** Whether `key` was parked and nothing happened on it since (tests, the log). */
  parked(key: string): boolean {
    return this.followed.get(key)?.parked ?? false;
  }

  /** Parks every engine idle for the idle time. -> the keys parked by this sweep. */
  async sweep(): Promise<string[]> {
    const ms = this.o.idleMs;
    if (ms === null) return [];
    const now = this.now();
    const out: string[] = [];
    await Promise.all(
      [...this.followed].map(async ([key, f]) => {
        if (f.parked || f.parking || now - f.last < ms) return;
        f.parking = true;
        const epoch = f.epoch;
        try {
          const ok = await f.park();
          // Something happened meanwhile (a message came): its clock runs again, it is not parked.
          if (this.followed.get(key) !== f || f.epoch !== epoch) return;
          if (ok) {
            f.parked = true;
            out.push(key);
            const idle = now - f.last;
            const took = idle < 60_000 ? `${Math.round(idle / 1000)} s` : `${Math.round(idle / 60_000)} min`;
            this.o.note?.(`engine ${key}: idle for ${took}; its process was stopped (the next message starts it again)`);
          } else f.last = now - ms + Math.min(ms, 60_000); // busy: asked again in a minute at most
        } catch (error) {
          if (f.epoch === epoch) f.last = now;
          this.o.note?.(`engine ${key}: idle-stop failed: ${(error as Error).message}`);
        } finally {
          f.parking = false;
        }
      }),
    );
    return out;
  }

  close(): void {
    for (const key of [...this.followed.keys()]) this.forget(key);
    this.disarm();
  }

  private arm() {
    if (this.timer || this.o.idleMs === null) return;
    const every = this.o.everyMs ?? Math.min(60_000, Math.max(5_000, Math.round(this.o.idleMs / 10)));
    if (!every) return;
    this.timer = setInterval(() => void this.sweep(), every);
    this.timer.unref?.();
  }

  private disarm() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
