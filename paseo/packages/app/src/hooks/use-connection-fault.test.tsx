/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostLinks, LinkRow, NetworkStatus } from "@/screens/network-status/model";
import {
  CONNECTION_FAULT_DEBOUNCE_MS,
  resetConnectionFaultsShown,
  useConnectionFault,
} from "./use-connection-fault";

let status: NetworkStatus;

vi.mock("@/hooks/use-network-status", () => ({
  useNetworkStatus: () => status,
}));
vi.mock("@/stores/outbox-store", () => ({
  useOutboxStore: (select: (state: { records: unknown[] }) => unknown) =>
    select({
      records: [
        { serverId: "host-1", state: "outbox" },
        { serverId: "host-1", state: "taken" },
      ],
    }),
}));

const okPhone: LinkRow = {
  id: "phone",
  state: "ok",
  reason: "phoneOnline",
  latencyMs: null,
  lastOkAt: null,
};

function hostWithDaemon(state: LinkRow["state"], reason: string): HostLinks {
  return {
    serverId: "host-1",
    label: "box",
    route: "direct",
    rows: [{ id: "daemon", state, reason, latencyMs: null, lastOkAt: null }],
    rtt: { medianMs: null, p95Ms: null, lossPct: null, samples: 0 },
    run: null,
  } as unknown as HostLinks;
}

function setDaemon(state: LinkRow["state"], reason: string) {
  status = { phone: okPhone, hosts: [hostWithDaemon(state, reason)] };
}

describe("useConnectionFault", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetConnectionFaultsShown();
    setDaemon("ok", "daemonOnline");
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits out a short blip, then shows the fault with the waiting count", () => {
    const { result, rerender } = renderHook(() => useConnectionFault("host-1"));
    setDaemon("down", "daemonReconnecting");
    rerender();
    expect(result.current).toBeNull();
    act(() => vi.advanceTimersByTime(CONNECTION_FAULT_DEBOUNCE_MS));
    expect(result.current).toMatchObject({
      link: "daemon",
      reason: "daemonReconnecting",
      waiting: 1,
    });
  });

  it("stays up while the reason changes between reconnect attempts", () => {
    const { result, rerender } = renderHook(() => useConnectionFault("host-1"));
    setDaemon("down", "daemonReconnecting");
    rerender();
    act(() => vi.advanceTimersByTime(CONNECTION_FAULT_DEBOUNCE_MS));
    setDaemon("down", "daemonOfflineWithError");
    rerender();
    expect(result.current?.reason).toBe("daemonOfflineWithError");
  });

  it("holds the host's outage while a reconnect attempt is only checking (OB1)", () => {
    const { result, rerender } = renderHook(() => useConnectionFault("host-1"));
    setDaemon("down", "daemonOfflineWithError");
    rerender();
    act(() => vi.advanceTimersByTime(CONNECTION_FAULT_DEBOUNCE_MS));
    expect(result.current).not.toBeNull();
    // The next attempt: a fresh connect reads "checking" for its first seconds, not a fault.
    setDaemon("checking", "daemonConnecting");
    rerender();
    expect(result.current).toMatchObject({ link: "daemon", reason: "daemonReconnecting" });
    act(() => vi.advanceTimersByTime(CONNECTION_FAULT_DEBOUNCE_MS * 5));
    expect(result.current).toMatchObject({ link: "daemon", reason: "daemonReconnecting" });
    setDaemon("ok", "daemonOnline");
    rerender();
    expect(result.current).toBeNull();
  });

  it("shows the outage at once in a panel opened after it was shown (one state per host, OB1)", () => {
    const first = renderHook(() => useConnectionFault("host-1"));
    setDaemon("down", "daemonReconnecting");
    first.rerender();
    act(() => vi.advanceTimersByTime(CONNECTION_FAULT_DEBOUNCE_MS));
    expect(first.result.current).not.toBeNull();
    // Another chat opened mid-outage, during a reconnect attempt's "checking" phase.
    setDaemon("checking", "daemonConnecting");
    first.rerender();
    const second = renderHook(() => useConnectionFault("host-1"));
    expect(second.result.current).toMatchObject({ link: "daemon", reason: "daemonReconnecting" });
    setDaemon("ok", "daemonOnline");
    first.rerender();
    second.rerender();
    expect(first.result.current).toBeNull();
    expect(second.result.current).toBeNull();
  });

  it("does not show a fresh connect that is only checking", () => {
    const { result, rerender } = renderHook(() => useConnectionFault("host-1"));
    setDaemon("checking", "daemonConnecting");
    rerender();
    act(() => vi.advanceTimersByTime(CONNECTION_FAULT_DEBOUNCE_MS * 5));
    expect(result.current).toBeNull();
  });

  it("hides as soon as the link is back", () => {
    const { result, rerender } = renderHook(() => useConnectionFault("host-1"));
    setDaemon("down", "daemonReconnecting");
    rerender();
    act(() => vi.advanceTimersByTime(CONNECTION_FAULT_DEBOUNCE_MS));
    setDaemon("ok", "daemonOnline");
    rerender();
    expect(result.current).toBeNull();
    setDaemon("down", "daemonReconnecting");
    rerender();
    expect(result.current).toBeNull();
  });
});
