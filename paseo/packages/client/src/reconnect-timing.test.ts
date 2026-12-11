import { describe, expect, it } from "vitest";
import { ReconnectTiming, type ReconnectTimingRecord } from "./reconnect-timing.js";

interface Harness {
  timing: ReconnectTiming;
  records: ReconnectTimingRecord[];
  advance: (ms: number) => void;
  awaitUiCalls: () => number;
}

function harness(options: { uiWaitMs?: number; maxOpenMs?: number } = {}): Harness {
  let clock = 1_000;
  let ids = 0;
  let awaitUi = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let nextTimer = 1;
  const records: ReconnectTimingRecord[] = [];
  const timing = new ReconnectTiming({
    emit: (record) => records.push(record),
    now: () => clock,
    wallNow: () => Date.UTC(2026, 0, 1) + clock,
    newId: () => `r${++ids}`,
    onAwaitUi: () => {
      awaitUi += 1;
    },
    uiWaitMs: options.uiWaitMs ?? 30_000,
    maxOpenMs: options.maxOpenMs,
    app: { version: "1.2.3", build: "45", platform: "ios" },
    setTimer: (fn, ms) => {
      const handle = nextTimer++;
      timers.set(handle, { at: clock + ms, fn });
      return handle;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
  });
  function advance(ms: number): void {
    clock += ms;
    for (const [handle, timer] of Array.from(timers.entries())) {
      if (timer.at <= clock) {
        timers.delete(handle);
        timer.fn();
      }
    }
  }
  return { timing, records, advance, awaitUiCalls: () => awaitUi };
}

/** Builds a socket and runs it to open, the way DaemonClient does. */
function openSocket(h: Harness, opts: { wsMs: number; e2eeMs: number; race?: boolean }) {
  const socket = h.timing.socket(opts.race ?? false);
  if (!opts.race) h.timing.attemptStarted(socket);
  else h.timing.raceStarted(socket);
  h.advance(opts.wsMs);
  socket.wsOpen();
  h.advance(opts.e2eeMs);
  socket.opened();
  return socket;
}

describe("ReconnectTiming", () => {
  it("records every phase of a foreground reconnect in order under one id", () => {
    const h = harness();
    h.timing.setTransport("direct-tailnet", true);
    // The old socket died while the app was at the back.
    h.timing.dropped("TRANSPORT_CLOSE", "socket closed", true);
    const dropId = h.timing.currentId;
    h.timing.backoffArmed();
    h.advance(400);
    h.timing.trigger("foreground", "connecting");
    const id = h.timing.currentId;
    expect(id).not.toBe(dropId);
    h.advance(100);
    openSocket(h, { wsMs: 300, e2eeMs: 50 });
    h.advance(40);
    h.timing.helloDone();
    expect(h.awaitUiCalls()).toBe(1);
    expect(h.timing.awaitingUi).toBe(true);
    h.advance(20);
    h.timing.dataReceived();
    h.advance(5);
    h.timing.dataReceived();
    h.advance(200);
    h.timing.uiUsable(2);

    // The drop's record was superseded by the foreground and carries no phases past dead.
    expect(h.records.map((r) => [r.id, r.trigger, r.outcome])).toEqual([
      [dropId, "drop", "superseded"],
      [id, "foreground", "ok"],
    ]);
    const record = h.records[1]!;
    expect(record.ph).toEqual({
      dead: -400,
      attempt: 100,
      ws: 400,
      e2ee: 450,
      hello: 490,
      data: 510,
      ui: 715,
    });
    expect(record.deadBy).toBe("TRANSPORT_CLOSE");
    expect(record.transport).toBe("direct-tailnet");
    expect(record.e2ee).toBe(true);
    expect(record.attempts).toBe(1);
    expect(record.backoffMs).toBe(500);
    expect(record.uiChats).toBe(2);
    expect(record.app).toEqual({ version: "1.2.3", build: "45", platform: "ios" });
    expect(record.at).toBe(new Date(Date.UTC(2026, 0, 1) + 1_400).toISOString());
    expect(record.tries).toEqual([{ s: 100, ws: 400, o: 450 }]);
    // Phases are monotonic.
    const order = ["dead", "attempt", "ws", "e2ee", "hello", "data", "ui"] as const;
    const values = order.map((phase) => record.ph[phase]!);
    expect([...values].sort((a, b) => a - b)).toEqual(values);
  });

  it("leaves out phases that never happened and closes without ui after the wait", () => {
    const h = harness({ uiWaitMs: 1_000 });
    h.timing.trigger("network", "connecting");
    h.timing.attemptStarted(null);
    h.advance(50);
    h.timing.helloDone();
    h.advance(999);
    expect(h.records).toHaveLength(0);
    h.advance(1);
    expect(h.records).toHaveLength(1);
    expect(h.records[0]).toMatchObject({
      trigger: "network",
      outcome: "ok",
      ph: { attempt: 0, hello: 50 },
    });
    expect(Object.keys(h.records[0]!.ph).sort()).toEqual(["attempt", "hello"]);
    expect(h.records[0]!.tries).toEqual([]);
  });

  it("records failed attempts and backoff before the one that got through", () => {
    const h = harness();
    h.timing.dropped("LIVENESS_TIMEOUT", null, true);
    h.timing.backoffArmed();
    h.advance(1_000);
    const first = openSocket(h, { wsMs: 0, e2eeMs: 0 });
    expect(first).toBeDefined();
    h.advance(200);
    h.timing.dropped("TRANSPORT_ERROR", "connect refused", false);
    h.timing.backoffArmed();
    h.advance(2_000);
    openSocket(h, { wsMs: 100, e2eeMs: 30 });
    h.timing.helloDone();
    h.timing.uiUsable(0);
    const [record] = h.records;
    expect(record).toMatchObject({
      trigger: "drop",
      outcome: "ok",
      attempts: 2,
      backoffMs: 3_000,
      deadBy: "LIVENESS_TIMEOUT",
      err: "connect refused",
      ph: { dead: 0, attempt: 1_000, ws: 3_300, e2ee: 3_330, hello: 3_330, ui: 3_330 },
    });
    expect(record!.tries).toEqual([
      { s: 1_000, ws: 1_000, o: 1_000, end: "TRANSPORT_ERROR" },
      { s: 3_200, ws: 3_300, o: 3_330 },
    ]);
  });

  it("closes a trigger as kept when the socket that was there answers", () => {
    const h = harness();
    h.timing.trigger("foreground", "connected");
    h.advance(80);
    h.timing.verified();
    expect(h.records).toEqual([
      expect.objectContaining({ trigger: "foreground", outcome: "kept", ph: { verify: 80 } }),
    ]);
  });

  it("counts a race socket that wins as the attempt that got through", () => {
    const h = harness();
    h.timing.trigger("foreground", "connected");
    h.advance(10);
    const race = openSocket(h, { race: true, wsMs: 200, e2eeMs: 40 });
    // The old socket did not answer: it is declared dead and the race socket is adopted.
    h.advance(10);
    h.timing.dropped("VERIFY_TIMEOUT", null, true);
    h.timing.attemptStarted(race);
    h.timing.helloDone();
    h.timing.uiUsable(1);
    expect(h.records[0]).toMatchObject({
      outcome: "ok",
      attempts: 1,
      races: 1,
      deadBy: "VERIFY_TIMEOUT",
      ph: { dead: 260, attempt: 10, ws: 210, e2ee: 250, hello: 260, ui: 260 },
      tries: [{ s: 10, ws: 210, o: 250, race: true }],
    });
  });

  it("marks a race socket closed unused and keeps the old one", () => {
    const h = harness();
    h.timing.trigger("network", "connected");
    const race = h.timing.socket(true);
    h.timing.raceStarted(race);
    h.advance(30);
    h.timing.raceDropped(race, "old-answered");
    h.timing.verified();
    expect(h.records[0]).toMatchObject({
      outcome: "kept",
      races: 1,
      tries: [{ s: 0, race: true, end: "old-answered" }],
    });
  });

  it("supersedes a reconnect when the app comes to the front again and carries the socket over", () => {
    const h = harness();
    h.timing.trigger("foreground", "connecting");
    const first = h.timing.currentId;
    const socket = h.timing.socket(false);
    h.timing.attemptStarted(socket);
    h.advance(500);
    h.timing.trigger("network", "connecting");
    h.advance(500);
    h.timing.trigger("foreground", "connecting");
    const second = h.timing.currentId;
    h.advance(100);
    socket.opened();
    h.timing.helloDone();
    h.timing.uiUsable(0);
    expect(h.records.map((r) => [r.id, r.outcome])).toEqual([
      [first, "superseded"],
      [second, "ok"],
    ]);
    expect(h.records[0]!.also).toEqual([{ k: "network", t: 500 }]);
    expect(h.records[1]).toMatchObject({ attempts: 1, ph: { attempt: -1_000, e2ee: 100 } });
  });

  it("starts a new record for a trigger that comes while the last one waits for its screen", () => {
    const h = harness();
    h.timing.trigger("network", "connecting");
    h.timing.attemptStarted(null);
    h.timing.helloDone();
    h.advance(10);
    h.timing.trigger("foreground", "connected");
    expect(h.records).toEqual([expect.objectContaining({ trigger: "network", outcome: "ok" })]);
    expect(h.timing.currentId).not.toBe(h.records[0]!.id);
  });

  it("records a failure when reconnecting is turned off", () => {
    const h = harness();
    h.timing.dropped("TRANSPORT_CLOSE", "auth rejected", true);
    h.timing.failed("auth rejected");
    expect(h.records[0]).toMatchObject({ outcome: "failed", err: "auth rejected" });
  });

  it("closes a reconnect that ran too long as failed at the next event", () => {
    const h = harness({ maxOpenMs: 60_000 });
    h.timing.dropped("TRANSPORT_CLOSE", null, true);
    h.advance(60_001);
    h.timing.trigger("foreground", "connecting");
    expect(h.records[0]).toMatchObject({
      trigger: "drop",
      outcome: "failed",
      err: "Still not connected",
    });
    expect(h.timing.currentId).not.toBeNull();
  });

  it("uses the expected kind and start time for the first connect", () => {
    const h = harness();
    h.timing.expect("launch", 600);
    h.timing.connectCalled();
    h.timing.attemptStarted(null);
    h.timing.helloDone();
    h.timing.uiUsable(0);
    expect(h.records[0]).toMatchObject({ trigger: "launch", ph: { attempt: 400, hello: 400 } });
  });

  it("treats an adopted connected client as hello for the pending kind", () => {
    const h = harness();
    h.timing.expect("switch");
    h.timing.adoptedConnected();
    h.timing.uiUsable(0);
    expect(h.records[0]).toMatchObject({
      trigger: "switch",
      outcome: "ok",
      ph: { hello: 0, ui: 0 },
    });
  });

  it("goes out as superseded when the client closes mid-reconnect", () => {
    const h = harness();
    h.timing.dropped("TRANSPORT_CLOSE", null, true);
    h.timing.closed();
    expect(h.records[0]).toMatchObject({ outcome: "superseded" });
    expect(h.timing.currentId).toBeNull();
  });

  it("keeps the tries and extra triggers bounded", () => {
    const h = harness();
    h.timing.dropped("TRANSPORT_CLOSE", null, true);
    for (let i = 0; i < 20; i += 1) {
      h.timing.attemptStarted(h.timing.socket(false));
      h.timing.trigger("network", "connecting");
      h.advance(10);
    }
    h.timing.helloDone();
    h.timing.uiUsable(0);
    expect(h.records[0]!.attempts).toBe(20);
    expect(h.records[0]!.tries).toHaveLength(12);
    expect(h.records[0]!.also).toHaveLength(8);
  });

  it("never lets a throwing sink break the caller", () => {
    const timing = new ReconnectTiming({
      emit: () => {
        throw new Error("disk full");
      },
    });
    timing.trigger("foreground", "connected");
    expect(() => timing.verified()).not.toThrow();
  });
});
