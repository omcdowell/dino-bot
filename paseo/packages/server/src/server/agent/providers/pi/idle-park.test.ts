import { describe, expect, test } from "vitest";
import type {
  AgentPersistenceHandle,
  AgentRuntimeInfo,
  AgentStreamEvent,
} from "../../agent-sdk-types.js";
import { engineIdleMs, IdleParkedSession, type ParkableSession } from "./idle-park.js";

interface FakePi {
  session: ParkableSession;
  closed: boolean;
  idle: boolean;
  turns: string[];
  emit(event: AgentStreamEvent): void;
}

function fakePi(index: number, handle: AgentPersistenceHandle): FakePi {
  const subscribers = new Set<(event: AgentStreamEvent) => void>();
  const pi: FakePi = {
    closed: false,
    idle: true,
    turns: [],
    emit(event) {
      for (const subscriber of subscribers) subscriber(event);
    },
    session: undefined as unknown as ParkableSession,
  };
  const runtimeInfo: AgentRuntimeInfo = { provider: "pi", sessionId: "s-1", model: `m-${index}` };
  pi.session = {
    provider: "pi",
    id: "s-1",
    capabilities: {} as ParkableSession["capabilities"],
    async run() {
      throw new Error("unused");
    },
    async startTurn(prompt) {
      if (pi.closed) throw new Error("closed pi");
      pi.turns.push(String(prompt));
      return { turnId: `t-${pi.turns.length}` };
    },
    subscribe(callback) {
      subscribers.add(callback);
      return () => subscribers.delete(callback);
    },
    async *streamHistory() {},
    async getRuntimeInfo() {
      return runtimeInfo;
    },
    async getAvailableModes() {
      return [];
    },
    async getCurrentMode() {
      return null;
    },
    async setMode() {},
    getPendingPermissions() {
      return [];
    },
    async respondToPermission() {},
    describePersistence() {
      return handle;
    },
    async interrupt() {},
    async close() {
      pi.closed = true;
    },
    async listCommands() {
      return [{ name: "compact", description: "", argumentHint: "" }];
    },
    tryHandleOutOfBand(prompt) {
      return typeof prompt === "string" && prompt.startsWith("/compact")
        ? { run: async () => {} }
        : null;
    },
    async idleNow() {
      return pi.idle && !pi.closed;
    },
  };
  return pi;
}

const HANDLE: AgentPersistenceHandle = {
  provider: "pi",
  sessionId: "s-1",
  nativeHandle: "/sessions/s-1.jsonl",
  metadata: { cwd: "/bot" },
};

function setup() {
  const pis = [fakePi(0, HANDLE)];
  const resumed: AgentPersistenceHandle[] = [];
  const wrapped = new IdleParkedSession(pis[0]!.session, {
    idleMs: 60 * 60_000,
    resume: async (handle) => {
      resumed.push(handle);
      const next = fakePi(pis.length, HANDLE);
      pis.push(next);
      return next.session;
    },
  });
  const events: AgentStreamEvent[] = [];
  wrapped.subscribe((event) => events.push(event));
  return { pis, resumed, wrapped, events };
}

describe("pi idle-stop", () => {
  test("reads DINOBOT_ENGINE_IDLE_MINUTES: 15 by default, never as the rollback", () => {
    expect(engineIdleMs({})).toBe(15 * 60_000);
    expect(engineIdleMs({ DINOBOT_ENGINE_IDLE_MINUTES: "2" })).toBe(120_000);
    expect(engineIdleMs({ DINOBOT_ENGINE_IDLE_MINUTES: "never" })).toBeNull();
    expect(engineIdleMs({ DINOBOT_ENGINE_IDLE_MINUTES: "0" })).toBeNull();
  });

  test("an idle pi closes; reads are answered while parked; the next turn resumes the same session file", async () => {
    const { pis, resumed, wrapped, events } = setup();
    await wrapped.getRuntimeInfo();
    expect(await wrapped.parkIfIdle()).toBe(true);
    expect(pis[0]!.closed).toBe(true);
    expect(wrapped.parked).toBe(true);
    expect(events).toEqual([]);
    expect(wrapped.id).toBe("s-1");
    expect(wrapped.describePersistence()).toEqual(HANDLE);
    expect(wrapped.getPendingPermissions()).toEqual([]);
    expect((await wrapped.getRuntimeInfo()).model).toBe("m-0");
    expect(await wrapped.listCommands()).toHaveLength(1);
    await wrapped.interrupt();
    expect(resumed).toEqual([]);

    const turn = await wrapped.startTurn("hello again");
    expect(turn.turnId).toBe("t-1");
    expect(resumed).toEqual([HANDLE]);
    expect(pis[1]!.turns).toEqual(["hello again"]);
    pis[1]!.emit({ type: "turn_started", provider: "pi", turnId: "t-1" });
    expect(events.map((event) => event.type)).toEqual(["turn_started"]);
    expect(pis[0]!.turns).toEqual([]);
  });

  test("a running turn or a busy pi is never closed", async () => {
    const { pis, wrapped } = setup();
    pis[0]!.emit({ type: "turn_started", provider: "pi", turnId: "t-1" });
    expect(await wrapped.parkIfIdle()).toBe(false);
    pis[0]!.emit({ type: "turn_completed", provider: "pi", turnId: "t-1" } as AgentStreamEvent);
    pis[0]!.idle = false;
    expect(await wrapped.parkIfIdle()).toBe(false);
    expect(pis[0]!.closed).toBe(false);
    pis[0]!.idle = true;
    expect(await wrapped.parkIfIdle()).toBe(true);
  });

  test("parked: /compact resumes pi to run it; ordinary text is not taken out of band", async () => {
    const { resumed, wrapped } = setup();
    expect(await wrapped.parkIfIdle()).toBe(true);
    expect(wrapped.tryHandleOutOfBand("plain words")).toBeNull();
    const handler = wrapped.tryHandleOutOfBand("/compact");
    expect(handler).not.toBeNull();
    await handler!.run({ emit: () => {} });
    expect(resumed).toHaveLength(1);
    expect(wrapped.parked).toBe(false);
  });

  test("two calls while parked resume pi once", async () => {
    const { resumed, wrapped, pis } = setup();
    expect(await wrapped.parkIfIdle()).toBe(true);
    await Promise.all([wrapped.startTurn("a"), wrapped.startTurn("b")]);
    expect(resumed).toHaveLength(1);
    expect(pis[1]!.turns).toEqual(["a", "b"]);
  });
});
