import type pino from "pino";

/**
 * The daemon's one notifier: every phone buzz goes through `notify`, whoever asks (agent
 * attention in the daemon, bot DMs and worker reports from the bots plugin, schedule runs). One
 * rule decides whether the phone buzzes, then every transport delivers to the devices it holds.
 *
 * The rule:
 *   1. The same `collapseId` within DEDUPE_MS is one notification: later ones are dropped.
 *   2. `urgency: "message"` (bot DMs, reports): one per `rateWindowMs` per `limitKey` (or
 *      `sender`). `urgency: "attention"` (an agent waits for the user) is not rate-limited.
 *   3. No transport holds a device: refused as `no_device`; nothing is queued.
 *
 * Transports: the built-in Expo sender (tokens the app registers with `register_push_token`) and
 * any a plugin registers (the APNs add-on's raw device tokens). A device token is held by one
 * transport only, so a notification reaches each device once.
 */
export interface Notification {
  /** Who asks: "daemon", or a plugin id. Stamped by the host, not the caller. */
  source: string;
  /** Who it is from: an agent id, bot name or worker:<name>. */
  sender: string;
  /** Whose rate-limit slot it uses, if not the sender's (a worker uses its bot's). */
  limitKey?: string;
  urgency: NotificationUrgency;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  collapseId?: string;
}

export type NotificationUrgency = "attention" | "message";

export type NotifyOutcome =
  | { kind: "sent"; sent: number; nextSlotAt: string | null }
  | { kind: "duplicate" }
  | { kind: "rate_limited"; retryAt: string; retryInSeconds: number; message: string }
  | { kind: "no_device"; message: string }
  | { kind: "failed"; message: string };

export interface NotifyTransport {
  id: string;
  /** Devices this transport can reach now. */
  devices(): number | Promise<number>;
  /** Delivers to every device it holds; resolves with how many accepted it. */
  deliver(notification: Notification): Promise<number>;
}

export interface NotifierOptions {
  logger: pino.Logger;
  /** Window of the per-sender limit on `message` notifications (default 10 min). */
  rateWindowMs?: number;
  now?: () => number;
}

export const DEDUPE_MS = 60_000;
export const DEFAULT_RATE_WINDOW_MS = 10 * 60_000;

export class Notifier {
  private readonly transports = new Map<string, NotifyTransport>();
  private readonly recent = new Map<string, number>();
  private readonly slots = new Map<string, number>();
  private readonly logger: pino.Logger;
  private readonly rateWindowMs: number;
  private readonly now: () => number;

  constructor(options: NotifierOptions) {
    this.logger = options.logger.child({ module: "notifier" });
    this.rateWindowMs = options.rateWindowMs ?? DEFAULT_RATE_WINDOW_MS;
    this.now = options.now ?? Date.now;
  }

  addTransport(transport: NotifyTransport): () => void {
    if (this.transports.has(transport.id)) {
      throw new Error(`Notify transport already registered: ${transport.id}`);
    }
    this.transports.set(transport.id, transport);
    return () => {
      if (this.transports.get(transport.id) === transport) this.transports.delete(transport.id);
    };
  }

  transportIds(): string[] {
    return [...this.transports.keys()].sort();
  }

  /** When `key` may next send a `message` notification (null: now). */
  nextSlotAt(key: string): string | null {
    const at = this.slots.get(key);
    return at !== undefined && at > this.now() ? new Date(at).toISOString() : null;
  }

  async notify(notification: Notification): Promise<NotifyOutcome> {
    const now = this.now();
    this.forgetOld(now);
    const log = {
      source: notification.source,
      sender: notification.sender,
      urgency: notification.urgency,
      collapseId: notification.collapseId ?? null,
    };
    if (notification.collapseId) {
      const dedupeKey = `${notification.source}\u0000${notification.collapseId}`;
      if (this.recent.has(dedupeKey)) {
        this.logger.info(log, "Notification dropped: duplicate");
        return { kind: "duplicate" };
      }
      this.recent.set(dedupeKey, now);
    }
    const key = notification.limitKey ?? notification.sender;
    if (notification.urgency === "message") {
      const slot = this.slots.get(key);
      if (slot !== undefined && slot > now) {
        const retryInSeconds = Math.ceil((slot - now) / 1000);
        this.logger.info({ ...log, retryInSeconds }, "Notification refused: rate limited");
        return {
          kind: "rate_limited",
          retryAt: new Date(slot).toISOString(),
          retryInSeconds,
          message: `one notification per ${Math.round(this.rateWindowMs / 60_000)} min per sender (${key}); next slot at ${new Date(slot).toISOString()} (in ${retryInSeconds} s)`,
        };
      }
    }
    const transports = [...this.transports.values()];
    const counts = await Promise.all(transports.map(async (t) => await t.devices()));
    const reachable = transports.filter((_, index) => (counts[index] ?? 0) > 0);
    if (reachable.length === 0) {
      this.logger.info(log, "Notification refused: no device");
      return {
        kind: "no_device",
        message: "no phone has registered for notifications; open the app on the phone once",
      };
    }
    const results = await Promise.allSettled(reachable.map((t) => t.deliver(notification)));
    const sent = results.reduce(
      (total, result) => total + (result.status === "fulfilled" ? result.value : 0),
      0,
    );
    const errors = results.flatMap((result, index) =>
      result.status === "rejected"
        ? [
            `${reachable[index]!.id}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`,
          ]
        : [],
    );
    if (sent === 0) {
      this.logger.warn({ ...log, errors }, "Notification reached no device");
      return { kind: "failed", message: errors.join("; ") || "no device accepted it" };
    }
    let nextSlotAt: string | null = null;
    if (notification.urgency === "message") {
      this.slots.set(key, now + this.rateWindowMs);
      nextSlotAt = new Date(now + this.rateWindowMs).toISOString();
    }
    this.logger.info({ ...log, sent, errors }, "Notification sent");
    return { kind: "sent", sent, nextSlotAt };
  }

  private forgetOld(now: number): void {
    for (const [key, at] of this.recent) if (now - at >= DEDUPE_MS) this.recent.delete(key);
    for (const [key, at] of this.slots) if (at <= now) this.slots.delete(key);
  }
}
