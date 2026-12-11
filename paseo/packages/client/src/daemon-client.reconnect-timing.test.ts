import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DaemonClient } from "./daemon-client.js";
import { ReconnectTiming, type ReconnectTimingRecord } from "./reconnect-timing.js";
import type { DaemonTransport } from "./daemon-client-transport-types.js";

const noopLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child() {
    return this;
  },
} as never;

/** One fake socket to the daemon: records what the client sends, answers pings unless silent. */
class FakeSocket {
  readonly sent: Array<Record<string, unknown>> = [];
  readonly createdAt = performance.now();
  readonly closes: Array<{ code?: number; reason?: string }> = [];
  silent = false;
  private onMessage: (data: unknown) => void = () => {};
  private onOpen: () => void = () => {};
  private onClose: (event?: unknown) => void = () => {};
  private unanswered: Array<Record<string, unknown>> = [];

  readonly transport: DaemonTransport = {
    send: (data) => {
      if (typeof data !== "string") return;
      const frame = JSON.parse(data) as Record<string, unknown>;
      this.sent.push(frame);
      if (this.silent) this.unanswered.push(frame);
      else this.answer(frame);
    },
    close: (code?: number, reason?: string) => {
      this.closes.push({ code, reason });
    },
    // Like a real socket, removing a listener stops delivery to it.
    onMessage: (handler) => {
      const bound = (data: unknown) => handler(data, typeof data !== "string");
      this.onMessage = bound;
      return () => {
        if (this.onMessage === bound) this.onMessage = () => {};
      };
    },
    onOpen: (handler) => {
      this.onOpen = handler;
      return () => {
        if (this.onOpen === handler) this.onOpen = () => {};
      };
    },
    onClose: (handler) => {
      this.onClose = handler;
      return () => {
        if (this.onClose === handler) this.onClose = () => {};
      };
    },
    onError: () => () => {},
  };

  open(): void {
    this.onOpen();
  }

  /** Heartbeat pings and session pings get their pong. */
  private answer(frame: Record<string, unknown>): void {
    if (frame.type === "ping") this.onMessage(JSON.stringify({ type: "pong" }));
    const message = frame.message as { type?: string; requestId?: string } | undefined;
    if (frame.type === "session" && message?.type === "ping") {
      const now = Date.now();
      this.frame({
        type: "session",
        message: {
          type: "pong",
          payload: {
            requestId: message.requestId,
            clientSentAt: now,
            serverReceivedAt: now,
            serverSentAt: now,
          },
        },
      });
    }
  }

  /** The link comes back for this socket: what was queued is answered. */
  revive(): void {
    this.silent = false;
    for (const frame of this.unanswered.splice(0)) this.answer(frame);
  }

  frame(frame: unknown): void {
    this.onMessage(JSON.stringify(frame));
  }

  /** A session message that is not a status (the client's first data). */
  data(): void {
    this.frame({
      type: "session",
      message: { type: "agent_deleted", payload: { agentId: "a1", requestId: "r1" } },
    });
  }

  status(status: string): void {
    this.frame({ type: "session", message: { type: "status", payload: { status } } });
  }

  serverInfo(): void {
    this.frame({
      type: "session",
      message: {
        type: "status",
        payload: { status: "server_info", serverId: "srv_timing", hostname: null, version: null },
      },
    });
  }

  dies(code = 1006, reason = ""): void {
    this.onClose({ code, reason });
  }

  hellos(): number {
    return this.sent.filter((frame) => frame.type === "hello").length;
  }
}

const clients: DaemonClient[] = [];

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"],
  });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** A client with the recorder attached, the way the app attaches it. */
function setup() {
  const sockets: FakeSocket[] = [];
  const records: ReconnectTimingRecord[] = [];
  const client = new DaemonClient({
    url: "ws://daemon.test/ws",
    clientId: "clsk_phone",
    logger: noopLogger,
    reconnect: { pathProbe: false, race: true },
    transportFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket.transport;
    },
  });
  const timing = new ReconnectTiming({ emit: (record) => records.push(record) });
  timing.setTransport("direct", false);
  client.setReconnectTiming(timing);
  clients.push(client);
  return { client, sockets, records, timing };
}

async function connectFirst(client: DaemonClient, sockets: FakeSocket[]): Promise<FakeSocket> {
  const connected = client.connect();
  await vi.advanceTimersByTimeAsync(0);
  const first = sockets[0]!;
  first.open();
  first.serverInfo();
  await connected;
  return first;
}

test("the first connect is one launch record from the expected start", async () => {
  const { client, sockets, records, timing } = setup();
  timing.expect("launch", performance.now() - 250);
  const first = await connectFirst(client, sockets);
  first.data();
  timing.uiUsable(0);
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    trigger: "launch",
    outcome: "ok",
    attempts: 1,
    ph: { attempt: 250, ws: 250, e2ee: 250, hello: 250, data: 250, ui: 250 },
  });
});

test("a dropped socket gives one drop record from dead to ui, backoff included", async () => {
  const { client, sockets, records, timing } = setup();
  const first = await connectFirst(client, sockets);
  timing.uiUsable(0);
  records.length = 0;

  first.dies(1006, "");
  const id = timing.currentId;
  expect(id).not.toBeNull();
  // The client waits its backoff, then builds the next socket.
  await vi.waitFor(async () => {
    await vi.advanceTimersByTimeAsync(50);
    expect(sockets).toHaveLength(2);
  });
  const second = sockets[1]!;
  await vi.advanceTimersByTimeAsync(120);
  second.open();
  await vi.advanceTimersByTimeAsync(30);
  second.serverInfo();
  await vi.advanceTimersByTimeAsync(10);
  second.data();
  await vi.advanceTimersByTimeAsync(200);
  timing.uiUsable(3);

  expect(records).toHaveLength(1);
  const record = records[0]!;
  expect(record.id).toBe(id);
  expect(record).toMatchObject({ trigger: "drop", outcome: "ok", attempts: 1, uiChats: 3 });
  expect(record.deadBy).toBeDefined();
  // The backoff the client chose decides when the attempt starts; every later phase follows it.
  const attempt = record.ph.attempt!;
  expect(record.ph).toEqual({
    dead: 0,
    attempt,
    ws: attempt + 120,
    e2ee: attempt + 120,
    hello: attempt + 150,
    data: attempt + 160,
    ui: attempt + 360,
  });
  expect(record.backoffMs).toBeGreaterThan(0);
  expect(record.backoffMs).toBeLessThanOrEqual(attempt);
  expect(record.tries).toEqual([{ s: attempt, ws: attempt + 120, o: attempt + 120 }]);
});

test("foreground on a healthy socket is a kept record and opens nothing new for good", async () => {
  const { client, sockets, records, timing } = setup();
  await connectFirst(client, sockets);
  timing.uiUsable(0);
  records.length = 0;

  client.ensureConnected({ verify: true, trigger: "foreground" });
  await vi.advanceTimersByTimeAsync(0);
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({ trigger: "foreground", outcome: "kept", ph: { verify: 0 } });
  expect(client.getConnectionState().status).toBe("connected");
});

test("foreground on a stuck socket: the race socket that wins is the attempt", async () => {
  const { client, sockets, records, timing } = setup();
  const first = await connectFirst(client, sockets);
  timing.uiUsable(0);
  records.length = 0;
  first.silent = true;
  await vi.advanceTimersByTimeAsync(12_000);

  client.ensureConnected({ verify: true, trigger: "foreground" });
  const id = timing.currentId;
  expect(sockets).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(300);
  sockets[1]!.open();
  await vi.advanceTimersByTimeAsync(40);
  sockets[1]!.serverInfo();
  timing.uiUsable(1);

  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    id,
    trigger: "foreground",
    outcome: "ok",
    races: 1,
    attempts: 1,
    ph: { attempt: 0, ws: 300, e2ee: 300, hello: 340, ui: 340 },
    tries: [{ s: 0, ws: 300, o: 300, race: true }],
  });
  expect(records[0]!.ph.dead).toBe(300);
});

test("closing the client mid-reconnect sends the record as superseded", async () => {
  const { client, sockets, records, timing } = setup();
  const first = await connectFirst(client, sockets);
  timing.uiUsable(0);
  records.length = 0;
  first.dies(1006, "");
  await client.close();
  expect(records).toEqual([expect.objectContaining({ trigger: "drop", outcome: "superseded" })]);
});
