/**
 * One push to the registered devices: config check, device lookup, rate limit, send, registry clean-up,
 * log. Every outcome is logged, sent or refused.
 */
import type { Settings } from "./config.ts";
import { ApnsKeyError } from "./jwt.ts";
import { buildPayload, type ApnsSender, type DeviceOutcome } from "./apns-client.ts";
import { tokenTail, type DeviceStore } from "./devices.ts";
import type { PushLog } from "./push-log.ts";
import type { RateLimiter } from "./rate-limit.ts";
import { expoTail, sendExpo, type ExpoDeviceStore, type ExpoOutcome, type FetchLike } from "./expo.ts";
import type { DeliveredNotification, PluginNotification, PluginNotifyOutcome } from "@getpaseo/plugin/server";

export interface NotifyInput {
  /** Who asked (bot name or worker:<name>), stamped by the caller (bot-dm). */
  sender: string;
  /**
   * Whose slot the push uses when the limit is per sender, if not the sender's own: bot-dm sets it
   * to the launching bot for a worker's push, so workers cannot dodge their bot's limit.
   */
  limitKey?: string;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  collapseId?: string;
}

export type NotifyResult =
  | {
      ok: true;
      code: "sent";
      sent: number;
      failed: number;
      devices: DeviceResult[];
      nextSlotAt: string;
    }
  | { ok: false; code: "rate_limited"; retryAt: string; retryInSeconds: number; message: string }
  | { ok: false; code: "no_device"; message: string }
  | { ok: false; code: "not_configured"; message: string }
  | { ok: false; code: "push_off"; message: string }
  | { ok: false; code: "key_error"; message: string }
  | { ok: false; code: "apns_failed"; devices: DeviceResult[]; message: string }
  | { ok: false; code: "expo_failed"; devices: DeviceResult[]; message: string };

/** One device's outcome: a raw-APNs device or (`via: "expo"`) an Expo push token. */
export type DeviceResult = { device: string } & (DeviceOutcome | ({ via: "expo" } & ExpoOutcome));

export interface NotifyDeps {
  settings: Settings;
  devices: DeviceStore;
  limiter: RateLimiter;
  log: PushLog;
  /** null when not configured. */
  sender: ApnsSender | null;
  /** Expo push tokens (`register-expo`), sent through Expo next to the raw-APNs devices; fetch for tests. */
  expo?: { devices: ExpoDeviceStore; fetch?: FetchLike };
  now?: () => number;
}

/** Marks our pushes in the notification data; the app's foreground handler keys on it. */
export const PUSH_SOURCE = "paseo-apns";

const excerpt = (s: string) => (s.length > 120 ? `${s.slice(0, 119)}…` : s);

export async function notify(input: NotifyInput, deps: NotifyDeps): Promise<NotifyResult> {
  const now = (deps.now ?? Date.now)();
  const key = input.limitKey ?? input.sender;
  const summary = {
    sender: input.sender,
    ...(input.limitKey && input.limitKey !== input.sender ? { limitKey: input.limitKey } : {}),
    title: excerpt(input.title),
    bodyChars: input.body.length,
  };
  const refuse = <R extends NotifyResult>(result: R, extra: Record<string, unknown> = {}): R => {
    deps.log.append(result.code === "apns_failed" || result.code === "expo_failed" || result.code === "key_error" ? "failed" : "refused", {
      ...summary,
      code: result.code,
      ...extra,
    });
    return result;
  };

  if (deps.settings.mode === "local") {
    return refuse({
      ok: false,
      code: "push_off",
      message: "remote push is off on this host (mode local); the app shows new messages when it is opened",
    });
  }
  const apns = deps.settings.apns;
  const sender = apns ? deps.sender : null;
  const devices = sender ? deps.devices.list().filter((d) => d.topic === apns!.topic) : [];
  const expoStore = deps.expo?.devices ?? null;
  const expoDevices = expoStore?.list() ?? [];
  if (!devices.length && !expoDevices.length) {
    if (!sender) {
      return refuse({ ok: false, code: "not_configured", message: `paseo-apns is not configured: ${deps.settings.configError ?? "no sender"}` });
    }
    return refuse({
      ok: false,
      code: "no_device",
      message: `no device is registered for ${apns!.topic} and no Expo push token; open the Paseo app on the phone once so it registers`,
    });
  }
  const check = deps.limiter.check(key, now);
  if (!check.ok) {
    const retryInSeconds = Math.ceil((check.retryAt - now) / 1000);
    return refuse(
      {
        ok: false,
        code: "rate_limited",
        retryAt: new Date(check.retryAt).toISOString(),
        retryInSeconds,
        message: `one push per ${Math.round(deps.settings.rateWindowMs / 60_000)} min${deps.settings.perSender ? ` per sender (${key})` : " across all senders"}; next slot at ${new Date(check.retryAt).toISOString()} (in ${retryInSeconds} s)`,
      },
      { retryAt: new Date(check.retryAt).toISOString() },
    );
  }
  const giveBack = deps.limiter.take(key, now);

  // `source` last, so callers cannot drop it: the app shows foreground banners only for it.
  const data = { kind: "alert", ...(deps.settings.serverId ? { serverId: deps.settings.serverId } : {}), ...(input.data ?? {}), source: PUSH_SOURCE };
  const payload = buildPayload({ title: input.title, body: input.body, data });
  // Both channels at once; sendExpo never throws (network and HTTP errors become "failed").
  const [apnsSettled, expoOutcomes] = await Promise.all([
    Promise.all(devices.map(async (d) => ({ device: tokenTail(d.token), ...(await sender!.send(d.environment, d.token, payload, input.collapseId)) }))).then(
      (results) => ({ results, error: null as unknown }),
      (error: unknown) => ({ results: [] as Array<{ device: string } & DeviceOutcome>, error }),
    ),
    expoDevices.length
      ? sendExpo(
          expoDevices.map((d) => d.token),
          { title: input.title, body: input.body, data },
          deps.expo?.fetch,
        )
      : Promise.resolve([] as ExpoOutcome[]),
  ]);
  let keyError: ApnsKeyError | null = null;
  if (apnsSettled.error) {
    if (!(apnsSettled.error instanceof ApnsKeyError)) {
      giveBack();
      throw apnsSettled.error;
    }
    keyError = apnsSettled.error;
  }

  devices.forEach((d, i) => {
    const r = apnsSettled.results[i];
    if (r?.status === "dropped") {
      deps.devices.remove(d.token);
      deps.log.append("token-dropped", { device: r.device, reason: r.reason, http: r.http });
    }
  });
  const expoResults: DeviceResult[] = expoDevices.map((d, i) => ({ device: expoTail(d.token), via: "expo" as const, ...expoOutcomes[i]! }));
  expoDevices.forEach((d, i) => {
    const r = expoOutcomes[i]!;
    if (r.status === "dropped") {
      expoStore!.remove(d.token);
      deps.log.append("token-dropped", { device: expoTail(d.token), reason: r.reason, via: "expo" });
    }
  });
  const results: DeviceResult[] = [...apnsSettled.results, ...expoResults];
  const sent = results.filter((r) => r.status === "sent").length;
  if (!sent) {
    giveBack();
    if (keyError) {
      return refuse({ ok: false, code: "key_error", message: `APNs key could not be used (${keyError.code})` }, { keyError: keyError.code, ...(expoResults.length ? { devices: results } : {}) });
    }
    const describe = results.map((r) => `${r.device} ${r.status}${"reason" in r ? ` ${r.reason}` : ""}`).join(", ");
    if (!devices.length) {
      return refuse({ ok: false, code: "expo_failed", devices: results, message: `Expo accepted it for no device: ${describe}` }, { devices: results });
    }
    return refuse({ ok: false, code: "apns_failed", devices: results, message: `APNs accepted it for no device: ${describe}` }, { devices: results });
  }
  deps.log.append("sent", { ...summary, devices: results, collapseId: input.collapseId ?? null, ...(keyError ? { keyError: keyError.code } : {}) });
  return {
    ok: true,
    code: "sent",
    sent,
    failed: results.length - sent,
    devices: results,
    nextSlotAt: new Date(now + deps.settings.rateWindowMs).toISOString(),
  };
}

/** The daemon's notifier (`server.notify`), on hosts that have one. */
export type HostNotify = (notification: PluginNotification) => Promise<PluginNotifyOutcome>;

/** The notification data the app keys on: `source` last, so callers cannot drop it. */
function alertData(settings: Settings, data: Record<string, unknown> | undefined): Record<string, unknown> {
  return { kind: "alert", ...(settings.serverId ? { serverId: settings.serverId } : {}), ...(data ?? {}), source: PUSH_SOURCE };
}

/**
 * /notify on a host with a notifier: the daemon's one rule decides (dedupe, per-sender limit, no
 * device) and its transports deliver: Expo tokens through the daemon, raw-APNs devices through
 * this add-on's transport (deliverApns). The limiter here only mirrors sent pushes for /status.
 */
export async function notifyViaHost(
  input: NotifyInput,
  deps: Pick<NotifyDeps, "settings" | "limiter" | "log" | "now"> & { hostNotify: HostNotify },
): Promise<NotifyResult> {
  const now = (deps.now ?? Date.now)();
  const key = input.limitKey ?? input.sender;
  const summary = {
    sender: input.sender,
    ...(input.limitKey && input.limitKey !== input.sender ? { limitKey: input.limitKey } : {}),
    title: excerpt(input.title),
    bodyChars: input.body.length,
    via: "notifier",
  };
  if (deps.settings.mode === "local") {
    deps.log.append("refused", { ...summary, code: "push_off" });
    return { ok: false, code: "push_off", message: "remote push is off on this host (mode local); the app shows new messages when it is opened" };
  }
  const outcome = await deps.hostNotify({
    sender: input.sender,
    ...(input.limitKey ? { limitKey: input.limitKey } : {}),
    urgency: "message",
    title: input.title,
    body: input.body,
    data: alertData(deps.settings, input.data),
    ...(input.collapseId ? { collapseId: input.collapseId } : {}),
  });
  switch (outcome.kind) {
    case "sent":
      deps.limiter.take(key, now);
      deps.log.append("sent", { ...summary, sent: outcome.sent, collapseId: input.collapseId ?? null });
      return {
        ok: true,
        code: "sent",
        sent: outcome.sent,
        failed: 0,
        devices: [],
        nextSlotAt: outcome.nextSlotAt ?? new Date(now + deps.settings.rateWindowMs).toISOString(),
      };
    case "duplicate":
      deps.log.append("refused", { ...summary, code: "duplicate", collapseId: input.collapseId ?? null });
      return { ok: true, code: "sent", sent: 0, failed: 0, devices: [], nextSlotAt: new Date(now).toISOString() };
    case "rate_limited":
      deps.log.append("refused", { ...summary, code: "rate_limited", retryAt: outcome.retryAt });
      return { ok: false, code: "rate_limited", retryAt: outcome.retryAt, retryInSeconds: outcome.retryInSeconds, message: outcome.message };
    case "no_device":
      deps.log.append("refused", { ...summary, code: "no_device" });
      return { ok: false, code: "no_device", message: outcome.message };
    case "failed":
      deps.log.append("failed", { ...summary, code: "apns_failed", message: outcome.message });
      return { ok: false, code: "apns_failed", devices: [], message: outcome.message };
  }
}

/** Raw-APNs devices this add-on can reach now (its notify transport's `devices`). */
export function apnsDeviceCount(deps: Pick<NotifyDeps, "settings" | "devices" | "sender">): number {
  const apns = deps.settings.apns;
  if (deps.settings.mode === "local" || !apns || !deps.sender) return 0;
  return deps.devices.list().filter((d) => d.topic === apns.topic).length;
}

/**
 * The add-on's notify transport: one notification from the daemon's notifier to every raw-APNs
 * device. Dead tokens are dropped; resolves with how many devices APNs accepted.
 */
export async function deliverApns(
  notification: DeliveredNotification,
  deps: Pick<NotifyDeps, "settings" | "devices" | "sender" | "log">,
): Promise<number> {
  const apns = deps.settings.apns;
  const sender = deps.sender;
  if (deps.settings.mode === "local" || !apns || !sender) return 0;
  const devices = deps.devices.list().filter((d) => d.topic === apns.topic);
  const ours = notification.data?.source === PUSH_SOURCE;
  const data = ours
    ? (notification.data ?? {})
    : { ...(deps.settings.serverId ? { serverId: deps.settings.serverId } : {}), ...(notification.data ?? {}) };
  const payload = buildPayload({ title: notification.title, body: notification.body, data });
  const results = await Promise.all(
    devices.map(async (d) => ({ device: tokenTail(d.token), ...(await sender.send(d.environment, d.token, payload, notification.collapseId)) })),
  );
  devices.forEach((d, i) => {
    const r = results[i];
    if (r?.status === "dropped") {
      deps.devices.remove(d.token);
      deps.log.append("token-dropped", { device: r.device, reason: r.reason, http: r.http });
    }
  });
  const sent = results.filter((r) => r.status === "sent").length;
  if (!ours) {
    deps.log.append(sent ? "sent" : "failed", {
      source: notification.source,
      sender: notification.sender,
      title: excerpt(notification.title),
      devices: results,
    });
  }
  return sent;
}
