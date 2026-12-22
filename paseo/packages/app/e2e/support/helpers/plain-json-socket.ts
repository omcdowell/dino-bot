import type { Page, WebSocketRoute } from "@playwright/test";
import type { ClientCapability } from "@getpaseo/protocol/client-capabilities";
import { daemonWsRoutePattern } from "./daemon-port";

/** The server side of a routed daemon socket, as the stubs use it. */
export type DaemonServerRoute = Pick<WebSocketRoute, "send" | "onMessage" | "close" | "onClose">;

/**
 * Client capabilities that change the frame encoding or message shape on the wire. Wire names,
 * type-checked against the protocol: Playwright loads the protocol's built `dist`, which can
 * lag the source this test tree is checked against.
 */
const ENCODING_CAPABILITIES: ClientCapability[] = [
  "compressed_frames",
  "checked_frames",
  "zstd_frames",
  "compact_v2",
  // Priority lanes may pack several messages into one {"type":"batch","m":[…]} frame
  // (3aab6062b6), more often under load, so a stub matching one message per frame misses some.
  "priority_sync",
];

/**
 * `ws.connectToServer()` for stubs that read or rewrite daemon messages. The daemon sends
 * compressed binary frames to a client that offers `compressed_frames`, and after
 * `server_info.features.checkedUplink` the app compresses its own frames too. Both use a
 * per-socket DEFLATE history, so a stub can neither read them nor replace one without
 * breaking the stream. This connection takes those capabilities (and priority_sync's batched
 * frames) out of the app's hello and turns `checkedUplink` off in `server_info`, so both
 * directions stay plain JSON text, one message per frame.
 * Sockets that are not routed keep the compressed path.
 */
export function connectPlainJson(ws: WebSocketRoute): DaemonServerRoute {
  const server = ws.connectToServer();
  return {
    send: (message) => server.send(withPlainJsonHello(message)),
    onMessage: (handler) => server.onMessage((message) => handler(withPlainJsonUplink(message))),
    close: (options) => server.close(options),
    onClose: (handler) => server.onClose(handler),
  };
}

function withPlainJsonHello(message: string | Buffer): string | Buffer {
  const hello = parseObject(message);
  if (hello?.type !== "hello" || !isObject(hello.capabilities)) return message;
  const capabilities = { ...hello.capabilities };
  for (const capability of ENCODING_CAPABILITIES) capabilities[capability] = false;
  return JSON.stringify({ ...hello, capabilities });
}

function withPlainJsonUplink(message: string | Buffer): string | Buffer {
  const envelope = parseObject(message);
  const status = isObject(envelope?.message) ? envelope.message : null;
  const payload = isObject(status?.payload) ? status.payload : null;
  if (
    envelope?.type !== "session" ||
    status?.type !== "status" ||
    payload?.status !== "server_info" ||
    !isObject(payload.features)
  ) {
    return message;
  }
  return JSON.stringify({
    ...envelope,
    message: {
      ...status,
      payload: { ...payload, features: { ...payload.features, checkedUplink: false } },
    },
  });
}

function parseObject(message: string | Buffer): Record<string, unknown> | null {
  if (typeof message !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(message);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** A daemon-to-app message as the stubs read it: the inner message of a session envelope. */
export interface ObservedDaemonMessage {
  type?: unknown;
  payload?: unknown;
}

/**
 * Calls `onMessage` for every message the E2E daemon sends the page, passing each frame on
 * unchanged. A `framereceived` listener cannot do this: unrouted sockets carry compressed
 * binary frames (ca655bdc93), so the socket is routed through `connectPlainJson`. Install it
 * before the page connects.
 */
export async function observeDaemonMessages(
  page: Page,
  onMessage: (message: ObservedDaemonMessage) => void,
): Promise<void> {
  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = connectPlainJson(browser);
    browser.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      const envelope = parseObject(message);
      const inner = envelope?.type === "session" ? envelope.message : envelope;
      if (isObject(inner)) onMessage(inner);
      browser.send(message);
    });
  });
}
