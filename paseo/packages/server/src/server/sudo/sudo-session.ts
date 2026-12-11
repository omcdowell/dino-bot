import type { SessionInboundMessage, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type { SudoApprovals } from "./sudo-approvals.js";
import type { SudoAskClaim, SudoAskerCheck } from "./sudo-asker.js";
import { NO_SUDO_CHANNEL, type SudoChannel } from "./sudo-channel.js";

type SudoInbound = Extract<
  SessionInboundMessage,
  { type: "sudo.ask.request" | "sudo.list_requests.request" | "sudo.answer.request" }
>;

export interface SudoSessionDeps {
  approvals: SudoApprovals | null;
  channelOf: (source: object | undefined) => SudoChannel;
  emit: (message: SessionOutboundMessage) => void;
  /** Aborts when the requesting socket goes away. */
  requestSignal: () => AbortSignal | undefined;
  /** Is the asking socket `paseo sudo`'s askpass helper under a real sudo (sudo-asker.ts)? */
  checkAsker: (source: object | undefined, claim: SudoAskClaim) => Promise<SudoAskerCheck>;
}

/**
 * The session side of sudo approval. Nothing here logs a message body: two of these messages
 * carry the password (sudo-messages.ts).
 */
export async function dispatchSudoMessage(
  msg: SessionInboundMessage,
  source: object | undefined,
  deps: SudoSessionDeps,
): Promise<void> {
  if (!isSudoInbound(msg)) return;
  const channel = deps.approvals ? deps.channelOf(source) : NO_SUDO_CHANNEL;
  switch (msg.type) {
    case "sudo.ask.request": {
      if (!deps.approvals?.enabled) {
        deps.emit(
          askResponse(msg.requestId, "unavailable", "Sudo approval is switched off on this host."),
        );
        return;
      }
      if (channel.role !== "local") {
        deps.emit(
          askResponse(msg.requestId, "refused", "Only a process on this machine can ask for sudo."),
        );
        return;
      }
      await askForPassword(msg, source, deps, deps.approvals);
      return;
    }
    case "sudo.list_requests.request": {
      const requests =
        deps.approvals?.enabled && channel.role === "app" ? deps.approvals.list() : [];
      deps.emit({
        type: "sudo.list_requests.response",
        payload: { requestId: msg.requestId, requests },
      });
      return;
    }
    case "sudo.answer.request": {
      const error = answerError(msg, channel, deps.approvals);
      if (error) {
        deps.emit(answerResponse(msg.requestId, error));
        return;
      }
      const result = deps.approvals!.answer({
        sudoRequestId: msg.sudoRequestId,
        decision: msg.decision,
        password: msg.password,
      });
      deps.emit(answerResponse(msg.requestId, result === "ok" ? null : result));
      return;
    }
  }
}

/** A local ask: the asker is checked first, and again before an approved password goes back. */
async function askForPassword(
  msg: Extract<SudoInbound, { type: "sudo.ask.request" }>,
  source: object | undefined,
  deps: SudoSessionDeps,
  approvals: SudoApprovals,
): Promise<void> {
  const claim = { argv: msg.argv, runAs: msg.runAs, preserveEnv: msg.preserveEnv };
  const asker = await deps.checkAsker(source, claim);
  if (!asker.ok) {
    deps.emit(askResponse(msg.requestId, "refused", refusedAsker(asker.reason)));
    return;
  }
  const result = await approvals.ask({
    requester: msg.requester,
    argv: msg.argv,
    cwd: msg.cwd,
    reason: msg.reason,
    runAs: msg.runAs,
    preserveEnv: msg.preserveEnv,
    runId: msg.runId,
    signal: deps.requestSignal(),
  });
  if (result.password !== undefined) {
    // Again just before the password leaves: the same helper, still under the same sudo.
    const still = await deps.checkAsker(source, claim);
    if (!still.ok || still.pid !== asker.pid || still.sudoPid !== asker.sudoPid) {
      deps.emit(
        askResponse(msg.requestId, "refused", refusedAsker(still.ok ? "it changed" : still.reason)),
      );
      return;
    }
  }
  deps.emit({
    type: "sudo.ask.response",
    payload: {
      requestId: msg.requestId,
      outcome: result.outcome,
      ...(result.password !== undefined ? { password: result.password } : {}),
      message: result.message,
    },
  });
}

function refusedAsker(reason: string): string {
  return `Only paseo sudo's askpass helper, run by sudo, can ask for the password (${reason}).`;
}

function answerError(
  msg: Extract<SudoInbound, { type: "sudo.answer.request" }>,
  channel: SudoChannel,
  approvals: SudoApprovals | null,
): "not_found" | "not_allowed" | "insecure_channel" | null {
  if (!approvals?.enabled) return "not_found";
  if (channel.role !== "app") return "not_allowed";
  if (msg.decision === "approve" && !channel.encrypted) return "insecure_channel";
  return null;
}

function askResponse(
  requestId: string,
  outcome: "unavailable" | "refused",
  message: string,
): SessionOutboundMessage {
  return { type: "sudo.ask.response", payload: { requestId, outcome, message } };
}

function answerResponse(
  requestId: string,
  error: "not_found" | "not_allowed" | "insecure_channel" | "password_required" | null,
): SessionOutboundMessage {
  return { type: "sudo.answer.response", payload: { requestId, ok: error === null, error } };
}

function isSudoInbound(msg: SessionInboundMessage): msg is SudoInbound {
  return (
    msg.type === "sudo.ask.request" ||
    msg.type === "sudo.list_requests.request" ||
    msg.type === "sudo.answer.request"
  );
}
