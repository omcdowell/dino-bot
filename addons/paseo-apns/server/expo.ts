/**
 * Expo push tokens: alerts to phones whose app build registers an Expo push token (transport
 * "expo", e.g. the DinoBot TestFlight build) instead of a raw APNs device token. The app sends the
 * token with the `register-expo` RPC; `notify` posts to Expo's push service (https://exp.host)
 * next to the raw-APNs devices. The publisher's EAS project holds the APNs key for those phones,
 * so nothing more is needed on the daemon.
 *
 * Expo's push service has no Live Activity push type; Live Activities stay on raw APNs.
 *
 * Registry: `expo-devices.json` (600). Tokens leave on Expo's `DeviceNotRegistered` ticket error
 * or `revoke-expo`. Push receipts (the second, delayed check) are not fetched.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
export const EXPO_TOKEN_RE = /^Expo(?:nent)?PushToken\[[A-Za-z0-9_-]{8,200}\]$/;
export const MAX_EXPO_DEVICES = 20;

export interface ExpoDevice {
  token: string;
  name: string | null;
  registeredAt: string;
  lastSeenAt: string;
}

/** Short tail for logs: the last 6 characters inside the brackets. */
export const expoTail = (token: string) => `…${token.slice(-7, -1)}`;

export class ExpoDeviceStore {
  constructor(
    private readonly path: string,
    private readonly now: () => number = Date.now,
  ) {}

  list(): ExpoDevice[] {
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8"));
      return Array.isArray(parsed?.devices) ? (parsed.devices as ExpoDevice[]).filter((d) => EXPO_TOKEN_RE.test(d?.token ?? "")) : [];
    } catch {
      return [];
    }
  }

  private write(devices: ExpoDevice[]) {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, devices }, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }

  /** Adds or refreshes a token; returns whether it was new. */
  register(input: { token: string; name?: string | null }): boolean {
    if (!EXPO_TOKEN_RE.test(input.token)) throw new Error("not an Expo push token");
    const at = new Date(this.now()).toISOString();
    const devices = this.list();
    const held = devices.find((d) => d.token === input.token);
    if (held) {
      held.name = input.name ?? held.name;
      held.lastSeenAt = at;
    } else {
      devices.push({ token: input.token, name: input.name ?? null, registeredAt: at, lastSeenAt: at });
    }
    devices.sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
    this.write(devices.slice(0, MAX_EXPO_DEVICES));
    return !held;
  }

  remove(token: string): boolean {
    const devices = this.list();
    const kept = devices.filter((d) => d.token !== token);
    if (kept.length === devices.length) return false;
    this.write(kept);
    return true;
  }
}

export interface ExpoMessage {
  title: string;
  body: string;
  data: Record<string, unknown>;
}

export type ExpoOutcome =
  | { status: "sent"; id: string | null }
  | { status: "dropped"; reason: string }
  | { status: "failed"; reason: string };

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

/** One request to Expo for all tokens (Expo takes up to 100 per request; we keep 20 at most). */
export async function sendExpo(tokens: string[], message: ExpoMessage, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<ExpoOutcome[]> {
  const body = JSON.stringify(
    tokens.map((to) => ({ to, title: message.title, body: message.body, data: message.data, sound: "default", priority: "high" })),
  );
  let response;
  try {
    response = await fetchImpl(EXPO_PUSH_URL, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body,
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    const reason = `network: ${(error as Error).name}`;
    return tokens.map(() => ({ status: "failed", reason }));
  }
  if (!response.ok) return tokens.map(() => ({ status: "failed", reason: `http ${response.status}` }));
  const parsed = (await response.json().catch(() => null)) as { data?: unknown } | null;
  const tickets = Array.isArray(parsed?.data) ? (parsed!.data as Array<Record<string, unknown>>) : [];
  return tokens.map((_, i) => {
    const ticket = tickets[i];
    if (!ticket) return { status: "failed", reason: "no ticket" };
    if (ticket.status === "ok") return { status: "sent", id: typeof ticket.id === "string" ? ticket.id : null };
    const code = (ticket.details as { error?: unknown } | undefined)?.error;
    const reason = typeof code === "string" ? code : "error";
    return reason === "DeviceNotRegistered" ? { status: "dropped", reason } : { status: "failed", reason };
  });
}
