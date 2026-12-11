import { describe, expect, it } from "vitest";
import type { SessionInboundMessage, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { SudoApprovals } from "./sudo-approvals.js";
import type { SudoChannel } from "./sudo-channel.js";
import type { SudoAskerCheck } from "./sudo-asker.js";
import { dispatchSudoMessage } from "./sudo-session.js";

const MARKER = "marker-pw-session-41";
const HELPER = { name: "helper" };
const PHONE = { name: "phone" };
const PLAIN_PHONE = { name: "plain-phone" };

const CHANNELS = new Map<object, SudoChannel>([
  [HELPER, { role: "local", encrypted: true }],
  [PHONE, { role: "app", encrypted: true }],
  [PLAIN_PHONE, { role: "app", encrypted: false }],
]);

const VERIFIED: SudoAskerCheck = { ok: true, pid: 200, sudoPid: 100 };

function harness(
  approvals: SudoApprovals | null = new SudoApprovals({ enabled: true, host: "h" }),
  /** The asker checks in order (at ask, then before the password goes back); the last repeats. */
  checks: SudoAskerCheck[] = [VERIFIED],
) {
  const sent: SessionOutboundMessage[] = [];
  let checked = 0;
  const dispatch = (msg: SessionInboundMessage, source: object) =>
    dispatchSudoMessage(msg, source, {
      approvals,
      channelOf: (from) => CHANNELS.get(from!) ?? { role: "none", encrypted: false },
      emit: (message) => sent.push(message),
      requestSignal: () => undefined,
      checkAsker: async () => checks[Math.min(checked++, checks.length - 1)]!,
    });
  return { sent, dispatch, approvals };
}

const ASK: SessionInboundMessage = {
  type: "sudo.ask.request",
  requestId: "ask-1",
  requester: "worker:alpha",
  argv: ["systemctl", "restart", "nginx"],
  cwd: "/srv",
  reason: null,
  runAs: null,
  preserveEnv: false,
  runId: "run-1",
};

/** The ask is open once the asker check has run. */
async function opened(approvals: SudoApprovals | null): Promise<void> {
  await expect.poll(() => approvals!.list().length).toBe(1);
}

function payloadOf(sent: SessionOutboundMessage[], type: string): Record<string, unknown> {
  const message = sent.find((m) => m.type === type) as { payload: Record<string, unknown> };
  expect(message).toBeDefined();
  return message.payload;
}

describe("dispatchSudoMessage", () => {
  it("runs ask -> list -> approve and returns the password only to the helper", async () => {
    const { sent, dispatch, approvals } = harness();
    const asked = dispatch(ASK, HELPER);
    await opened(approvals);

    await dispatch({ type: "sudo.list_requests.request", requestId: "list-1" }, PHONE);
    const { requests } = payloadOf(sent, "sudo.list_requests.response") as {
      requests: Array<{ id: string; argv: string[] }>;
    };
    expect(requests).toHaveLength(1);
    expect(requests[0]!.argv).toEqual(["systemctl", "restart", "nginx"]);

    await dispatch(
      {
        type: "sudo.answer.request",
        requestId: "answer-1",
        sudoRequestId: requests[0]!.id,
        decision: "approve",
        password: MARKER,
      },
      PHONE,
    );
    await asked;
    expect(payloadOf(sent, "sudo.answer.response")).toEqual({
      requestId: "answer-1",
      ok: true,
      error: null,
    });
    expect(payloadOf(sent, "sudo.ask.response")).toEqual({
      requestId: "ask-1",
      outcome: "approved",
      password: MARKER,
      message: null,
    });
    // The password is in the ask response and nowhere else.
    const carrying = sent.filter((m) => JSON.stringify(m).includes(MARKER)).map((m) => m.type);
    expect(carrying).toEqual(["sudo.ask.response"]);
  });

  it("refuses an ask that is not sudo's askpass helper: no card", async () => {
    const { sent, dispatch, approvals } = harness(undefined, [
      { ok: false, reason: "its parent is not sudo" },
    ]);
    await dispatch(ASK, HELPER);
    expect(payloadOf(sent, "sudo.ask.response")).toMatchObject({
      outcome: "refused",
      message: expect.stringMatching(/askpass helper, run by sudo.*parent is not sudo/),
    });
    expect(approvals!.list()).toEqual([]);
  });

  it("keeps the password when the asker is no longer the one checked at ask", async () => {
    for (const later of [
      { ok: false as const, reason: "no process of this user holds the connection" },
      { ok: true as const, pid: 999, sudoPid: 100 },
    ]) {
      const { sent, dispatch, approvals } = harness(undefined, [VERIFIED, later]);
      const asked = dispatch(ASK, HELPER);
      await opened(approvals);
      approvals!.answer({
        sudoRequestId: approvals!.list()[0]!.id,
        decision: "approve",
        password: MARKER,
      });
      await asked;
      expect(payloadOf(sent, "sudo.ask.response")).toMatchObject({ outcome: "refused" });
      expect(JSON.stringify(sent)).not.toContain(MARKER);
    }
  });

  it("refuses an ask from anything but a local session", async () => {
    const { sent, dispatch, approvals } = harness();
    await dispatch(ASK, PHONE);
    expect(payloadOf(sent, "sudo.ask.response")).toMatchObject({ outcome: "refused" });
    expect(approvals!.list()).toEqual([]);
  });

  it("refuses an answer from the local CLI and an approve over plaintext", async () => {
    const { sent, dispatch, approvals } = harness();
    void dispatch(ASK, HELPER);
    await opened(approvals);
    const id = approvals!.list()[0]!.id;
    const answer = (requestId: string, decision: "approve" | "deny") =>
      ({
        type: "sudo.answer.request",
        requestId,
        sudoRequestId: id,
        decision,
        password: MARKER,
      }) as const;

    await dispatch(answer("from-helper", "approve"), HELPER);
    await dispatch(answer("from-plain", "approve"), PLAIN_PHONE);
    const errors = sent
      .filter((m) => m.type === "sudo.answer.response")
      .map((m) => (m as { payload: { error: string | null } }).payload.error);
    expect(errors).toEqual(["not_allowed", "insecure_channel"]);
    expect(approvals!.list()).toHaveLength(1);

    // A deny carries no secret, so plaintext may send it.
    await dispatch(answer("deny-plain", "deny"), PLAIN_PHONE);
    expect(approvals!.list()).toEqual([]);
  });

  it("shows the list only to the app", async () => {
    const { sent, dispatch, approvals } = harness();
    void dispatch(ASK, HELPER);
    await opened(approvals);
    await dispatch({ type: "sudo.list_requests.request", requestId: "l" }, HELPER);
    expect(payloadOf(sent, "sudo.list_requests.response")).toEqual({
      requestId: "l",
      requests: [],
    });
  });

  it("answers unavailable when the host has it switched off", async () => {
    const { sent, dispatch } = harness(new SudoApprovals({ enabled: false, host: "h" }));
    await dispatch(ASK, HELPER);
    expect(payloadOf(sent, "sudo.ask.response")).toMatchObject({ outcome: "unavailable" });
  });
});
