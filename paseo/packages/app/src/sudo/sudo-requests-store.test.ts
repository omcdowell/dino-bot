import { beforeEach, describe, expect, it } from "vitest";
import type { SudoRequest } from "@getpaseo/protocol/messages";
import { formatSudoCommand } from "./sudo-command-text";
import { selectNextSudoRequest, useSudoRequestsStore } from "./sudo-requests-store";

function request(id: string, createdAt: string, overrides: Partial<SudoRequest> = {}): SudoRequest {
  return {
    id,
    requester: "worker:alpha",
    argv: ["systemctl", "restart", "nginx"],
    cwd: "/srv",
    host: "host-a",
    reason: null,
    runAs: null,
    preserveEnv: false,
    attempt: 1,
    createdAt,
    expiresAt: createdAt,
    ...overrides,
  };
}

beforeEach(() => {
  useSudoRequestsStore.setState({ byHost: {}, laterIds: {} });
});

describe("sudo requests store", () => {
  it("shows the oldest open request across hosts and counts the rest", () => {
    const store = useSudoRequestsStore.getState();
    store.setHostRequests("host-1", [request("b", "2026-01-01T00:00:02Z")]);
    store.setHostRequests("host-2", [request("a", "2026-01-01T00:00:01Z")]);
    expect(selectNextSudoRequest(useSudoRequestsStore.getState())).toMatchObject({
      serverId: "host-2",
      request: { id: "a" },
      othersWaiting: 1,
    });
  });

  it("skips a request put off with Later until a push asks to show all", () => {
    const store = useSudoRequestsStore.getState();
    store.setHostRequests("host-1", [
      request("a", "2026-01-01T00:00:01Z"),
      request("b", "2026-01-01T00:00:02Z"),
    ]);
    store.later("a");
    expect(selectNextSudoRequest(useSudoRequestsStore.getState())?.request.id).toBe("b");
    store.later("b");
    expect(selectNextSudoRequest(useSudoRequestsStore.getState())).toBeNull();
    store.showAll();
    expect(selectNextSudoRequest(useSudoRequestsStore.getState())?.request.id).toBe("a");
  });

  it("forgets Later for requests the host closed, and drops a disconnected host", () => {
    const store = useSudoRequestsStore.getState();
    store.setHostRequests("host-1", [request("a", "2026-01-01T00:00:01Z")]);
    store.later("a");
    store.setHostRequests("host-1", []);
    expect(useSudoRequestsStore.getState().laterIds).toEqual({});

    store.setHostRequests("host-1", [request("c", "2026-01-01T00:00:03Z")]);
    store.clearHost("host-1");
    expect(useSudoRequestsStore.getState().byHost).toEqual({});
    expect(selectNextSudoRequest(useSudoRequestsStore.getState())).toBeNull();
  });
});

describe("formatSudoCommand", () => {
  it("shows every argument in full, quoting anything a shell would split or expand", () => {
    const long = "x".repeat(3000);
    expect(
      formatSudoCommand(["apt-get", "install", "-y", "a b", "it's", "$(rm -rf /)", "", long]),
    ).toBe(`apt-get install -y 'a b' 'it'\\''s' '$(rm -rf /)' '' ${long}`);
  });
});
