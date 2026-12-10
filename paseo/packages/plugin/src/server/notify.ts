/**
 * Phone notifications through the daemon's one notifier (server: notifier/notifier.ts). The
 * daemon decides whether the phone buzzes (duplicates, per-sender limit); plugins only ask.
 */
export interface PluginNotification {
  /** Who it is from: a bot name or worker:<name>. */
  sender: string;
  /** Whose rate-limit slot it uses, if not the sender's (a worker uses its bot's). */
  limitKey?: string;
  /** `attention`: someone waits for the user (not rate-limited). `message`: a DM or report. */
  urgency: "attention" | "message";
  title: string;
  body: string;
  data?: Record<string, unknown>;
  /** Same id within a minute = one notification. */
  collapseId?: string;
}

export type PluginNotifyOutcome =
  | { kind: "sent"; sent: number; nextSlotAt: string | null }
  | { kind: "duplicate" }
  | { kind: "rate_limited"; retryAt: string; retryInSeconds: number; message: string }
  | { kind: "no_device"; message: string }
  | { kind: "failed"; message: string };

/** A notification as a transport receives it: `source` is the plugin id or "daemon". */
export interface DeliveredNotification extends PluginNotification {
  source: string;
}

/**
 * Delivery to devices the daemon does not hold itself (the APNs add-on's raw device tokens). The
 * daemon calls it for every notification its rule lets through; one transport per plugin.
 */
export interface NotifyTransportRegistration {
  devices(): number | Promise<number>;
  /** Resolves with how many devices accepted it. */
  deliver(notification: DeliveredNotification): Promise<number>;
}
