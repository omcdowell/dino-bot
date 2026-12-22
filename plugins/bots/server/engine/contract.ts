/**
 * The engine contract under OptChat, version 1 (design: OE1; units U1-U3). 1: caps.turnContext, the turn context.
 *
 * OptChat is the memory: the log, the view, compaction, the inbox journal and its receipts, the system prompt's text,
 * where cache marks go. An engine runs the model loop: it takes a message, runs a turn, reports what happened. This
 * file is the whole of what the memory side may ask of an engine and the whole of what an engine may tell it.
 *
 * Shapes follow the Agent Client Protocol where it has one (prompt, updates, cancel, permission, stop reasons), so an
 * ACP agent adapts thinly; what ACP has no word for (the view, cache marks, one-shot completions) is a capability.
 * No pi, Claude Code or Paseo type is imported here.
 *
 * Every new provider implements this contract (an EngineSession, its caps stated in shared/engines.ts) and joins the
 * conformance suite, test/engine-contract.test.ts. pi is the one exception: OptChat runs inside pi's process, so pi
 * stays on Paseo's own pi provider; the suite still checks that provider through test/pi-bench.ts against PI_CAPS.
 */

export const ENGINE_CONTRACT_VERSION = 1;

/** What an engine can do: in shared/ beside the engine table (shared/engines.ts), which the app reads too. */
import type { EngineCaps } from "../../shared/engine-caps";
export type { EngineCaps };

/**
 * What every turn is given besides the tools: the memory's view, the standing instructions, the previous exchange, the
 * message (engine/turn-context.ts, built in pi-optchat's API for pi and the daemon's engines alike). The memory side
 * builds it from the memory, never from an engine's transcript; an engine only delivers it, in the form its
 * caps.turnContext names. test/turn-context.test.ts checks that every engine's first turn after a completed exchange
 * carries it, after a restart and an engine switch too.
 */
export type { TurnContext, TurnContextSource, PreviousExchange } from "./turn-context";

export type EnginePart ={ type: "text"; text: string } | { type: "image"; data: string; mimeType: string } | { type: "file"; path: string; name?: string };

/** A message for the engine. `id` is the inbox journal's: the ack and the turn name it, the log's receipt is it. */
export interface EngineMessage {
  id: string;
  parts: EnginePart[];
}

export type EngineFailureKind =
  /** The engine never took the message. Nothing ran; the message is still the memory side's to keep or drop. */
  | "undelivered"
  /** Not signed in, or the sign-in was refused. */
  | "auth"
  /** The plan's or the key's limit; `retryAt` when the engine says. */
  | "rate-limit"
  /** The engine is not installed, did not start, or its process died. */
  | "unavailable"
  /** The engine answered in a way this contract does not know (a version drift). */
  | "protocol"
  /** The model provider's or the engine's own error. */
  | "engine";

export interface EngineFailure {
  kind: EngineFailureKind;
  message: string;
  status?: number;
  /** ISO time. */
  retryAt?: string;
}

/** Thrown by `send`, `complete` and `configure`. A failure inside a turn is not thrown: it is that turn's end. */
export class EngineError extends Error implements EngineFailure {
  constructor(
    readonly kind: EngineFailureKind,
    message: string,
    readonly status?: number,
    readonly retryAt?: string,
  ) {
    super(message);
    this.name = "EngineError";
  }
}

export interface EngineUsage {
  /** What it was spent on: a turn's model requests, or a compaction's. */
  kind: "turn" | "compaction";
  /** Uncached input tokens: the cache reads are not in it (they are `cacheRead`). */
  input?: number;
  /** Output tokens, thinking included. */
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** null: the engine has no price for it (a plan login). */
  costUsd?: number | null;
  model?: string | null;
  /** What a compaction ran on: the engine's own completion ("Antigravity", "Codex"), "pi", or "Claude Code". */
  engine?: string;
  /** A compaction whose cost is in the engine's own session cost already: shown per model, not added to the total. */
  inRun?: boolean;
  rateLimits?: Array<{ kind: string; percentUsed: number; resetsAt?: string }>;
  /** The engine's own figures, kept for its usage page. */
  raw?: unknown;
}

/**
 * An engine's usage as the chat's ledger counts it (Claude Code's field names): the one mapping for turns and
 * summaries. `input` is already uncached, so nothing is taken off it. (Until AU1 the cache reads were taken off,
 * and agy showed 5.8K uncached for a real 293K.)
 */
export function ledgerTokens(u: EngineUsage): { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number } {
  const n = (x: number | undefined) => (typeof x === "number" && Number.isFinite(x) && x > 0 ? x : 0);
  return { input_tokens: n(u.input), output_tokens: n(u.output), cache_read_input_tokens: n(u.cacheRead), cache_creation_input_tokens: n(u.cacheWrite) };
}

/**
 * What an engine reports. Rules every engine keeps (test/engine-contract.test.ts):
 *   1. `turn.start` … `turn.end` bracket a turn; every event between them carries its `turn`; one end per start;
 *      no second start before the end.
 *   2. `text` and `thinking` carry the block's whole text so far, never a delta: a lost or repeated event cannot
 *      split or double an answer. The block's last event has `final: true`.
 *   3. A stop is `turn.end` with reason `stopped`, never `error`.
 *   4. A turn the engine started by itself (a background task's notice) has `message: null`.
 *   5. Turn ids are unique across sessions and restarts of the host: a turn id alone routes an event to its chat.
 *   6. A turn cut short by the engine (its process or session gone) still ends: reason `error`, kind `unavailable`.
 */
export type EngineEvent =
  /**
   * `origin` (only with `message: null`): `engine` for the engine's own input (a background task's notice), `person`
   * for what someone typed in the engine's own interface. Absent: not known.
   */
  | { type: "turn.start"; turn: string; message: string | null; text?: string; origin?: "engine" | "person" }
  /** A message (or the engine's own notice, `message: null`) that joined the running turn. */
  | { type: "turn.input"; turn: string; message: string | null; text?: string; origin?: "engine" | "person" }
  | { type: "text"; turn: string; block: string; text: string; final: boolean }
  | { type: "thinking"; turn: string; block: string; text: string; final: boolean }
  | {
      type: "tool";
      turn: string;
      id: string;
      name: string;
      phase: "running" | "done";
      input?: unknown;
      output?: string;
      isError?: boolean;
      images?: Array<{ data: string; mimeType?: string }>;
    }
  | { type: "permission"; turn: string | null; id: string; tool: string; input: Record<string, unknown>; title?: string; description?: string }
  | { type: "permission.done"; id: string }
  | { type: "usage"; turn: string | null; usage: EngineUsage }
  | { type: "turn.end"; turn: string; reason: "done" | "stopped" | "refused" | "error"; error?: EngineFailure; detail?: string }
  /** ready: takes messages. blocked: waits on something in its own interface. restarted: a new engine session (the memory holds). */
  /** `since`: when the engine began to wait (ms since the epoch), the same for one wait however often it is told. */
  | { type: "session"; state: "ready" | "blocked" | "restarted" | "closed"; detail?: string; since?: number }
  | { type: "notice"; level: "info" | "warning"; text: string };

/**
 * What `send` resolves with. `turn`: the message started that turn. `into-turn`: it joined that running turn.
 * `before`: the engine had taken it already, in a turn this session did not see (sent before a restart of the host,
 * or logged by the engine with no turn of its own): delivered, never again.
 */
export type EngineAccepted = { accepted: "turn" | "into-turn"; turn: string } | { accepted: "before"; turn: null };

export interface EngineSession {
  readonly caps: EngineCaps;
  /**
   * Hands a message over. Resolves once the engine has taken it, never before: `turn` when it started a turn of its
   * own, `into-turn` when it joined the running one, `before` when it had it already. Rejects with EngineError
   * `undelivered` when the engine never took it (and never will), `protocol` for a part the engine cannot take
   * (caps.images), `unavailable` once the session is closed. The same id twice is delivered once (the second call
   * resolves as the first did). An engine that is busy or restarting keeps the message: `send` waits.
   */
  send(message: EngineMessage): Promise<EngineAccepted>;
  /** Stops the running turn: resolves once its `turn.end` (reason `stopped`) is out. Idle: resolves, nothing happens. */
  interrupt(): Promise<void>;
  /** The owner's answer to a `permission` event (caps.permissions "ask"). */
  permission?(id: string, answer: { allow: boolean; message?: string; input?: Record<string, unknown> }): Promise<void>;
  /** The model and effort for the next turn (caps.configure). */
  configure?(run: { model?: string; effort?: string }): Promise<void>;
  /** A one-shot completion on the engine's login, outside any turn (caps.complete): compaction summaries. */
  complete?(request: { system: string; prompt: string; model?: string; effort?: string; signal?: AbortSignal }): Promise<{ text: string; usage?: EngineUsage }>;
  /**
   * Idle-stop (engine/idle.ts): stops the engine's process while nothing is unfinished (no turn, no queued or
   * undelivered message, no permission or background task waiting) and keeps the session open; the next `send` starts
   * the process again on the same memory, with no event either way. -> true when no process of this session runs
   * now; false when it is busy (asked again later). Absent: the engine is never stopped for idleness.
   */
  park?(): Promise<boolean>;
  on(listener: (event: EngineEvent) => void): () => void;
  close(): Promise<void>;
}

/** The weakest engine: what an unknown capability counts as. */
export const NO_CAPS: EngineCaps = {
  context: "none",
  turnContext: "none",
  systemPrompt: "engine",
  ack: "text",
  steer: "next-turn",
  images: "none",
  cacheMarks: "none",
  complete: false,
  hostTools: "none",
  permissions: "none",
  survivesRestart: false,
  thinking: false,
  toolProgress: false,
  subagents: "result",
  usage: { tokens: false, cost: false, rateLimits: false },
  configure: false,
};

/**
 * The optional methods an engine must offer for its capabilities (C24): `permission` exactly when permissions are
 * asked through the contract, `configure` and `complete` exactly when their flags say so. Empty: the session fits.
 */
export function capsMismatch(session: EngineSession): string[] {
  const out: string[] = [];
  const has = (m: "permission" | "configure" | "complete") => typeof session[m] === "function";
  if (has("permission") !== (session.caps.permissions === "ask")) out.push(`permission(): ${has("permission") ? "offered" : "missing"} with permissions "${session.caps.permissions}"`);
  if (has("configure") !== session.caps.configure) out.push(`configure(): ${has("configure") ? "offered" : "missing"} with configure ${session.caps.configure}`);
  if (has("complete") !== session.caps.complete) out.push(`complete(): ${has("complete") ? "offered" : "missing"} with complete ${session.caps.complete}`);
  return out;
}

/** Why OptChat cannot run on an engine with these capabilities (empty: it can). The settings page shows these. */
export function blockers(caps: EngineCaps): string[] {
  const out: string[] = [];
  if (caps.context === "none") out.push("the engine keeps its own history: the memory's view cannot replace it");
  if (caps.turnContext === "none") out.push("the engine cannot be given the turn context (the view, the previous exchange)");
  if (caps.hostTools === "none") out.push("the memory's tools (zoom, search_memory, date) cannot reach the model");
  return out;
}
