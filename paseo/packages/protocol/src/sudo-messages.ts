import { z } from "zod";

/**
 * Sudo approval (server_info.features.sudoApproval): a bot or worker on the host runs
 * `paseo sudo -- <command>`; sudo asks its askpass helper for the password; the helper asks the
 * daemon (`sudo.ask.request`, local sessions only); the daemon shows the request to paired apps
 * (`sudo.requests.update`); the user approves with the password or denies (`sudo.answer.request`,
 * app sessions only); the helper gets the password in `sudo.ask.response` and prints it to sudo.
 *
 * The password appears in exactly two messages: `sudo.answer.request` (app to daemon, over the
 * app's encrypted channel) and `sudo.ask.response` (daemon to the waiting helper). Nothing else,
 * the request list included, ever carries it.
 */

export const SUDO_MAX_ARGV = 256;
export const SUDO_MAX_ARG_CHARS = 4096;
export const SUDO_MAX_PASSWORD_CHARS = 1024;

export const SudoRequestSchema = z.object({
  id: z.string(),
  /** Who asked: a bot name, `worker:<name>`, or the Unix user when the CLI could not tell. */
  requester: z.string(),
  /** The exact argv sudo runs, never truncated. */
  argv: z.array(z.string()),
  cwd: z.string(),
  host: z.string(),
  reason: z.string().nullable(),
  /** `sudo -u <user>`; null runs as root. */
  runAs: z.string().nullable(),
  /** `sudo -E`: the caller's environment is kept. */
  preserveEnv: z.boolean(),
  /** 1 for the first prompt; sudo asks again after a wrong password. */
  attempt: z.number().int().min(1),
  createdAt: z.string(),
  expiresAt: z.string(),
});
export type SudoRequest = z.infer<typeof SudoRequestSchema>;

export const SudoAskRequestSchema = z.object({
  type: z.literal("sudo.ask.request"),
  requestId: z.string(),
  requester: z.string().min(1).max(200),
  argv: z.array(z.string().max(SUDO_MAX_ARG_CHARS)).min(1).max(SUDO_MAX_ARGV),
  cwd: z.string().max(SUDO_MAX_ARG_CHARS),
  reason: z.string().max(2000).nullable(),
  runAs: z.string().max(200).nullable(),
  preserveEnv: z.boolean(),
  /** One `paseo sudo` run; the daemon counts its prompts (wrong-password retries). */
  runId: z.string().min(1).max(100),
});

export const SudoAskOutcomeSchema = z.enum([
  "approved",
  "denied",
  "expired",
  /** The host has sudo approval switched off, or no paired app can answer. */
  "unavailable",
  /** This requester already has an open request. */
  "busy",
  /** Asked from a session that is not on this machine. */
  "refused",
]);
export type SudoAskOutcome = z.infer<typeof SudoAskOutcomeSchema>;

export const SudoAskResponseSchema = z.object({
  type: z.literal("sudo.ask.response"),
  payload: z.object({
    requestId: z.string(),
    outcome: SudoAskOutcomeSchema,
    /** Only with outcome "approved". */
    password: z.string().optional(),
    message: z.string().nullable(),
  }),
});

export const SudoListRequestsRequestSchema = z.object({
  type: z.literal("sudo.list_requests.request"),
  requestId: z.string(),
});

export const SudoListRequestsResponseSchema = z.object({
  type: z.literal("sudo.list_requests.response"),
  payload: z.object({
    requestId: z.string(),
    requests: z.array(SudoRequestSchema),
  }),
});

export const SudoAnswerRequestSchema = z.object({
  type: z.literal("sudo.answer.request"),
  requestId: z.string(),
  sudoRequestId: z.string(),
  decision: z.enum(["approve", "deny"]),
  /** Required with "approve"; never logged or stored. */
  password: z.string().max(SUDO_MAX_PASSWORD_CHARS).optional(),
});

export const SudoAnswerErrorSchema = z.enum([
  /** Already answered, expired or withdrawn. */
  "not_found",
  /** Answers come only from a paired app, never from a session on this machine. */
  "not_allowed",
  /** Approve needs an encrypted connection (direct E2EE or the relay) or this machine. */
  "insecure_channel",
  "password_required",
]);

export const SudoAnswerResponseSchema = z.object({
  type: z.literal("sudo.answer.response"),
  payload: z.object({
    requestId: z.string(),
    ok: z.boolean(),
    error: SudoAnswerErrorSchema.nullable(),
  }),
});

/** Every open request, sent whenever the set changes (no password, ever). */
export const SudoRequestsUpdateMessageSchema = z.object({
  type: z.literal("sudo.requests.update"),
  payload: z.object({
    subscriptionId: z.string().optional(),
    requests: z.array(SudoRequestSchema),
  }),
});
