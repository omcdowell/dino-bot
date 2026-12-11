import { randomUUID } from "node:crypto";
import type { SudoAskOutcome, SudoRequest } from "@getpaseo/protocol/messages";

/**
 * Open sudo requests (server_info.features.sudoApproval). In memory only: a request, its answer
 * and above all the password are never written anywhere. A restart drops every open request;
 * each waiting helper then fails and sudo reports no password.
 *
 * The password lives in exactly one place: the closure that resolves the waiting `ask` promise.
 * `SudoRequest` (what the list and the app see) has no field for it.
 */

/** PASEO_SUDO_APPROVAL (config `daemon.sudoApproval`): on unless false/0/no/off. */
export function sudoApprovalFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (env.PASEO_SUDO_APPROVAL ?? "").trim().toLowerCase();
  return !["false", "0", "no", "off"].includes(value);
}

export const SUDO_REQUEST_TIMEOUT_MS = 5 * 60_000;
/** Open requests across the host; past it a new ask is "busy". */
export const SUDO_MAX_OPEN = 8;
/** How long a run's prompt count is kept after its last prompt (sudo retries within seconds). */
const RUN_MEMORY_MS = 10 * 60_000;

export interface SudoAskInput {
  requester: string;
  argv: string[];
  cwd: string;
  reason: string | null;
  runAs: string | null;
  preserveEnv: boolean;
  runId: string;
  /** Withdraws the request (the helper's connection closed). */
  signal?: AbortSignal;
}

export interface SudoAskResult {
  outcome: SudoAskOutcome;
  password?: string;
  message: string | null;
}

export type SudoAnswerResult = "ok" | "not_found" | "password_required";

export interface SudoApprovalsOptions {
  enabled: boolean;
  host: string;
  timeoutMs?: number;
  maxOpen?: number;
  now?: () => number;
  /** Called once per new request (push notification). Never given a password. */
  onRequest?: (request: SudoRequest) => void;
}

interface OpenRequest {
  request: SudoRequest;
  settle: (result: SudoAskResult) => void;
}

export class SudoApprovals {
  readonly enabled: boolean;
  private readonly host: string;
  private readonly timeoutMs: number;
  private readonly maxOpen: number;
  private readonly now: () => number;
  private readonly onRequest?: (request: SudoRequest) => void;
  private readonly open = new Map<string, OpenRequest>();
  private readonly runs = new Map<string, { prompts: number; lastAt: number }>();
  private readonly listeners = new Set<(requests: SudoRequest[]) => void>();

  constructor(options: SudoApprovalsOptions) {
    this.enabled = options.enabled;
    this.host = options.host;
    this.timeoutMs = options.timeoutMs ?? SUDO_REQUEST_TIMEOUT_MS;
    this.maxOpen = options.maxOpen ?? SUDO_MAX_OPEN;
    this.now = options.now ?? Date.now;
    this.onRequest = options.onRequest;
  }

  list(): SudoRequest[] {
    return [...this.open.values()].map((entry) => entry.request);
  }

  onChange(listener: (requests: SudoRequest[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  ask(input: SudoAskInput): Promise<SudoAskResult> {
    if (!this.enabled) {
      return Promise.resolve({
        outcome: "unavailable",
        message: "Sudo approval is switched off on this host.",
      });
    }
    if (input.signal?.aborted) {
      return Promise.resolve({ outcome: "denied", message: "The request was withdrawn." });
    }
    for (const entry of this.open.values()) {
      if (entry.request.requester === input.requester) {
        return Promise.resolve({
          outcome: "busy",
          message: `${input.requester} already has a sudo request waiting for an answer.`,
        });
      }
    }
    if (this.open.size >= this.maxOpen) {
      return Promise.resolve({
        outcome: "busy",
        message: "Too many sudo requests are waiting for an answer.",
      });
    }

    const nowMs = this.now();
    this.forgetOldRuns(nowMs);
    const run = this.runs.get(input.runId) ?? { prompts: 0, lastAt: nowMs };
    run.prompts += 1;
    run.lastAt = nowMs;
    this.runs.set(input.runId, run);

    const request: SudoRequest = {
      id: randomUUID(),
      requester: input.requester,
      argv: [...input.argv],
      cwd: input.cwd,
      host: this.host,
      reason: input.reason,
      runAs: input.runAs,
      preserveEnv: input.preserveEnv,
      attempt: run.prompts,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + this.timeoutMs).toISOString(),
    };

    let finish: (result: SudoAskResult) => void = () => undefined;
    const settled = new Promise<SudoAskResult>((resolve) => {
      finish = resolve;
    });
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onAbort = () => settle({ outcome: "denied", message: "The request was withdrawn." });
    // The first answer, timeout, withdrawal or shutdown wins; later ones find no open entry.
    const settle = (result: SudoAskResult) => {
      if (this.open.get(request.id)?.settle !== settle) return;
      this.open.delete(request.id);
      if (timer) clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      finish(result);
      this.changed();
    };
    this.open.set(request.id, { request, settle });
    timer = setTimeout(
      () => settle({ outcome: "expired", message: "No answer within 5 minutes." }),
      this.timeoutMs,
    );
    timer.unref?.();
    input.signal?.addEventListener("abort", onAbort, { once: true });
    this.changed();
    this.onRequest?.(request);
    return settled;
  }

  answer(input: {
    sudoRequestId: string;
    decision: "approve" | "deny";
    password?: string;
  }): SudoAnswerResult {
    const entry = this.open.get(input.sudoRequestId);
    if (!entry) return "not_found";
    if (input.decision === "deny") {
      entry.settle({ outcome: "denied", message: "Denied in the app." });
      return "ok";
    }
    if (typeof input.password !== "string" || input.password.length === 0) {
      return "password_required";
    }
    entry.settle({ outcome: "approved", password: input.password, message: null });
    return "ok";
  }

  /** Daemon shutdown: every waiting helper fails at once. */
  close(): void {
    // settle() deletes from the map; a Map iterator copes with that.
    for (const entry of this.open.values()) {
      entry.settle({ outcome: "unavailable", message: "The daemon is stopping." });
    }
  }

  private forgetOldRuns(nowMs: number): void {
    for (const [runId, run] of this.runs) {
      if (nowMs - run.lastAt > RUN_MEMORY_MS) this.runs.delete(runId);
    }
  }

  private changed(): void {
    const requests = this.list();
    for (const listener of this.listeners) listener(requests);
  }
}
