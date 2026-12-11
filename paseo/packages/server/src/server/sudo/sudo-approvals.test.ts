import { afterEach, describe, expect, it, vi } from "vitest";
import type { SudoRequest } from "@getpaseo/protocol/messages";
import { SudoApprovals, sudoApprovalFromEnv, type SudoAskInput } from "./sudo-approvals.js";

const MARKER = "marker-pw-7f3a9c";

function ask(overrides: Partial<SudoAskInput> = {}): SudoAskInput {
  return {
    requester: "worker:alpha",
    argv: ["apt-get", "install", "-y", "jq"],
    cwd: "/srv/project",
    reason: "install jq",
    runAs: null,
    preserveEnv: false,
    runId: "run-1",
    ...overrides,
  };
}

function approvals(options: Partial<ConstructorParameters<typeof SudoApprovals>[0]> = {}) {
  return new SudoApprovals({ enabled: true, host: "host-a", ...options });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("SudoApprovals", () => {
  it("lists a new request with the full argv and no password, then approves with one", async () => {
    const sudo = approvals();
    const seen: SudoRequest[][] = [];
    sudo.onChange((requests) => seen.push(requests));
    const pending = sudo.ask(ask());

    const [request] = sudo.list();
    expect(request).toMatchObject({
      requester: "worker:alpha",
      argv: ["apt-get", "install", "-y", "jq"],
      cwd: "/srv/project",
      host: "host-a",
      reason: "install jq",
      attempt: 1,
    });
    expect(sudo.answer({ sudoRequestId: request!.id, decision: "approve", password: MARKER })).toBe(
      "ok",
    );
    await expect(pending).resolves.toEqual({
      outcome: "approved",
      password: MARKER,
      message: null,
    });
    expect(sudo.list()).toEqual([]);
    expect(seen.map((list) => list.length)).toEqual([1, 0]);
    expect(JSON.stringify(seen)).not.toContain(MARKER);
  });

  it("denies", async () => {
    const sudo = approvals();
    const pending = sudo.ask(ask());
    expect(sudo.answer({ sudoRequestId: sudo.list()[0]!.id, decision: "deny" })).toBe("ok");
    const result = await pending;
    expect(result.outcome).toBe("denied");
    expect(result).not.toHaveProperty("password");
  });

  it("refuses an approve without a password and keeps the request open", () => {
    const sudo = approvals();
    void sudo.ask(ask());
    const id = sudo.list()[0]!.id;
    expect(sudo.answer({ sudoRequestId: id, decision: "approve" })).toBe("password_required");
    expect(sudo.answer({ sudoRequestId: id, decision: "approve", password: "" })).toBe(
      "password_required",
    );
    expect(sudo.list()).toHaveLength(1);
  });

  it("expires after the timeout", async () => {
    vi.useFakeTimers();
    const sudo = approvals({ timeoutMs: 1000 });
    const pending = sudo.ask(ask());
    vi.advanceTimersByTime(999);
    expect(sudo.list()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    await expect(pending).resolves.toMatchObject({ outcome: "expired" });
    expect(sudo.list()).toEqual([]);
    expect(sudo.answer({ sudoRequestId: "gone", decision: "deny" })).toBe("not_found");
  });

  it("counts a wrong-password retry of the same run as the next attempt, with a new card", async () => {
    const sudo = approvals();
    const first = sudo.ask(ask());
    const firstId = sudo.list()[0]!.id;
    sudo.answer({ sudoRequestId: firstId, decision: "approve", password: "wrong" });
    await first;
    // sudo rejected the password and runs the helper again: same run id.
    const second = sudo.ask(ask());
    const [retry] = sudo.list();
    expect(retry!.id).not.toBe(firstId);
    expect(retry!.attempt).toBe(2);
    expect(sudo.answer({ sudoRequestId: firstId, decision: "approve", password: MARKER })).toBe(
      "not_found",
    );
    sudo.answer({ sudoRequestId: retry!.id, decision: "approve", password: MARKER });
    await expect(second).resolves.toMatchObject({ outcome: "approved", password: MARKER });
    // Another run starts at 1.
    void sudo.ask(ask({ runId: "run-2" }));
    expect(sudo.list()[0]!.attempt).toBe(1);
  });

  it("keeps one open request per requester and answers each concurrent request separately", async () => {
    const sudo = approvals();
    const alpha = sudo.ask(ask());
    await expect(sudo.ask(ask({ runId: "run-other" }))).resolves.toMatchObject({
      outcome: "busy",
    });
    const beta = sudo.ask(ask({ requester: "worker:beta", runId: "run-beta" }));
    const byRequester = new Map(sudo.list().map((request) => [request.requester, request.id]));
    expect(byRequester.size).toBe(2);

    sudo.answer({
      sudoRequestId: byRequester.get("worker:beta")!,
      decision: "approve",
      password: "b",
    });
    sudo.answer({ sudoRequestId: byRequester.get("worker:alpha")!, decision: "deny" });
    await expect(beta).resolves.toMatchObject({ outcome: "approved", password: "b" });
    await expect(alpha).resolves.toMatchObject({ outcome: "denied" });
  });

  it("caps open requests across the host", async () => {
    const sudo = approvals({ maxOpen: 2 });
    void sudo.ask(ask({ requester: "a" }));
    void sudo.ask(ask({ requester: "b" }));
    await expect(sudo.ask(ask({ requester: "c" }))).resolves.toMatchObject({ outcome: "busy" });
  });

  it("withdraws a request when the helper goes away", async () => {
    const sudo = approvals();
    const controller = new AbortController();
    const pending = sudo.ask(ask({ signal: controller.signal }));
    controller.abort();
    await expect(pending).resolves.toMatchObject({ outcome: "denied" });
    expect(sudo.list()).toEqual([]);
  });

  it("fails every waiting helper when the daemon stops", async () => {
    const sudo = approvals();
    const a = sudo.ask(ask({ requester: "a" }));
    const b = sudo.ask(ask({ requester: "b" }));
    sudo.close();
    await expect(a).resolves.toMatchObject({ outcome: "unavailable" });
    await expect(b).resolves.toMatchObject({ outcome: "unavailable" });
  });

  it("is unavailable when switched off", async () => {
    const sudo = approvals({ enabled: false });
    await expect(sudo.ask(ask())).resolves.toMatchObject({ outcome: "unavailable" });
    expect(sudo.list()).toEqual([]);
  });

  it("tells the push hook about a new request, without a password", () => {
    const onRequest = vi.fn();
    const sudo = approvals({ onRequest });
    void sudo.ask(ask());
    expect(onRequest).toHaveBeenCalledTimes(1);
    expect(Object.keys(onRequest.mock.calls[0]![0]).sort()).toEqual(
      [
        "argv",
        "attempt",
        "createdAt",
        "cwd",
        "expiresAt",
        "host",
        "id",
        "preserveEnv",
        "reason",
        "requester",
        "runAs",
      ].sort(),
    );
  });
});

describe("sudoApprovalFromEnv", () => {
  it("is on by default and off for false, 0, no and off", () => {
    expect(sudoApprovalFromEnv({})).toBe(true);
    expect(sudoApprovalFromEnv({ PASEO_SUDO_APPROVAL: "true" })).toBe(true);
    for (const value of ["false", "0", "no", "off", " OFF "]) {
      expect(sudoApprovalFromEnv({ PASEO_SUDO_APPROVAL: value })).toBe(false);
    }
  });
});
