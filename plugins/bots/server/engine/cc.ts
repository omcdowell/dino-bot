/**
 * Today's Claude Code engine behind the engine contract (contract.ts), for both of its runtimes. Nothing in server/cc
 * changes for it: this reads CcEngine's events and calls its inbox and the launcher.
 *
 * What the contract costs each runtime: the SDK acks by id and asks permissions through the daemon; the TUI acks by
 * matching typed text and shows permissions in its own terminal. Neither can place cache marks (only the view-cache
 * shim in front of an API proxy can), and both hand the view over by compaction after each turn. The engine runs its
 * own compactions (CcEngine.compress), so `complete` is not offered here yet.
 */
import { randomBytes } from "node:crypto";
import type { CcEngine, CcEvent } from "../cc/engine";
import type { CcLaunch } from "../cc/runtime";
import { EngineError, type EngineAccepted, type EngineCaps, type EngineEvent, type EngineMessage, type EngineSession } from "./contract";
import { isRateLimit } from "../limits";

/** The capabilities live in the engine table (shared/engines.ts) with the engine's other facts. */
export { CC_SDK_CAPS, CC_TUI_CAPS } from "../../shared/engines";

/**
 * The text a Claude Code bot is given for a message: its text parts, a file by its path. An image has no place here
 * (caps.images "path": provider.ts saves it and sends a file part); `send` refuses one.
 */
export function ccText(message: EngineMessage): string {
  return message.parts
    .map((p) => (p.type === "text" ? p.text : p.type === "file" ? `[file: ${p.path}]` : ""))
    .filter(Boolean)
    .join("\n");
}

/** Claude Code's origin of input it took by itself, as the contract says it (task-notification: the engine's own). */
const originOf = (origin: string | undefined): { origin?: "engine" | "person" } =>
  origin === "task-notification" ? { origin: "engine" } : origin === "composer" ? { origin: "person" } : {};

/**
 * The Claude Code session with what only the memory side's inbox can do here: `cancel` drops a message not yet typed
 * (CcEngine.cancel); its `send` then never settles and is forgotten.
 */
export type CcEngineSession = EngineSession & { cancel(id: string): boolean };

/** How long interrupt waits for Claude Code's turn end after the launcher's interrupt returned. */
const STOP_GRACE_MS = 3_000;
/** interrupt's longest wait in all: the turn ends then even if the launcher's interrupt never returned. */
const STOP_LIMIT_MS = 15_000;

export interface CcSessionOptions {
  /** interrupt's wait for the turn's end after the launcher's interrupt (tests: short). */
  stopGraceMs?: number;
  /** interrupt's longest wait in all (tests: short). */
  stopLimitMs?: number;
}

/** A prefix for this session's turn ids, so turn ids never repeat across sessions or daemon restarts (contract rule 5). */
const sessionPrefix = () => `cc-${randomBytes(6).toString("hex")}`;

/**
 * One bot's Claude Code as an EngineSession. `launch` stops a turn and answers permissions; `engine` holds the bot's
 * inbox and reports its events. Close it before opening another on the same engine.
 */
export function ccSession(bot: string, engine: CcEngine, launch: Pick<CcLaunch, "interrupt" | "answer" | "park" | "wake">, caps: EngineCaps, options: CcSessionOptions = {}): CcEngineSession {
  const listeners = new Set<(e: EngineEvent) => void>();
  const emit = (e: EngineEvent) => {
    for (const l of [...listeners]) l(e);
  };
  const waiting = new Map<string, { resolve: (a: EngineAccepted) => void; reject: (e: Error) => void }>();
  const sent = new Map<string, Promise<EngineAccepted>>();
  let stops: Array<() => void> = [];
  const prefix = sessionPrefix();
  let turn: string | null = null;
  let turns = 0;
  let step = 0;
  let closed = false;
  /** Stopped for idleness (park): the next send starts Claude Code again. */
  let parked = false;
  /** Thinking blocks of the running turn not yet closed: their text so far, closed (final) at the step's or turn's end. */
  const thinking = new Map<string, string>();
  /** The open answer block of the running step: closed (final) when the step's whole answer comes. */
  const block = () => `${turn}:${step}`;

  const closeThinking = () => {
    if (!turn) return;
    for (const [b, text] of thinking) emit({ type: "thinking", turn, block: b, text, final: true });
    thinking.clear();
  };
  const end = (reason: "done" | "stopped" | "refused" | "error", extra: { error?: EngineError | { kind: EngineError["kind"]; message: string }; detail?: string } = {}) => {
    if (!turn) return;
    closeThinking();
    const ended = turn;
    turn = null;
    const error = extra.error ? { kind: extra.error.kind, message: extra.error.message } : undefined;
    emit({ type: "turn.end", turn: ended, reason, ...(error ? { error } : {}), ...(extra.detail ? { detail: extra.detail } : {}) });
    const s = stops;
    stops = [];
    for (const stop of s) stop();
  };

  const onCc = (e: CcEvent) => {
    if (closed) return;
    switch (e.type) {
      case "started": {
        // Rule 1: no second start before the end. A start with one open means its end was lost.
        if (turn) end("error", { error: { kind: "protocol", message: "a new turn started before this one's end" } });
        turn = `${prefix}-${++turns}`;
        step = 0;
        emit({ type: "turn.start", turn, message: e.id, text: e.text, ...(e.id ? {} : originOf(e.origin)) });
        if (e.id) waiting.get(e.id)?.resolve({ accepted: "turn", turn });
        return;
      }
      case "into":
        if (turn) emit({ type: "turn.input", turn, message: null, text: e.text, ...originOf(e.origin) });
        return;
      case "merged":
        if (turn) {
          emit({ type: "turn.input", turn, message: e.id, text: e.text });
          waiting.get(e.id)?.resolve({ accepted: "into-turn", turn });
        } else waiting.get(e.id)?.resolve({ accepted: "before", turn: null }); // logged with no turn of its own
        return;
      case "undelivered": {
        const w = waiting.get(e.id);
        if (!w) return;
        // Not delivered: the memory side may send it again, and that send is tried again.
        sent.delete(e.id);
        w.reject(new EngineError("undelivered", e.reason));
        return;
      }
      case "step":
        if (!turn) return;
        if (!e.partial) closeThinking();
        emit({ type: "text", turn, block: block(), text: e.answer, final: !e.partial });
        if (!e.partial) step++;
        return;
      case "thinking":
        if (!turn) return;
        thinking.set(e.block, e.text);
        emit({ type: "thinking", turn, block: e.block, text: e.text, final: false });
        return;
      case "tool":
        if (turn) emit({ type: "tool", turn, id: e.id, name: e.name, phase: e.phase, input: e.input, output: e.output, isError: e.isError, images: e.images });
        return;
      case "complete": {
        const reason = e.aborted && e.reason !== "error" && e.reason !== "refusal" ? "stopped" : e.reason === "refusal" ? "refused" : e.reason === "error" ? "error" : "done";
        // A 429 or plan limit is kind rate-limit (contract.ts): the daemon resumes the bot when it resets (server/limits.ts).
        if (reason === "error") end("error", { error: { kind: isRateLimit(e.detail) ? "rate-limit" : "engine", message: e.detail ?? "Claude Code reported an error" }, ...(e.detail ? { detail: e.detail } : {}) });
        else end(reason, e.detail ? { detail: e.detail } : {});
        return;
      }
      case "permission":
        emit({ type: "permission", turn, id: e.id, tool: e.tool, input: e.input, title: e.title, description: e.description });
        return;
      case "permission-done":
        emit({ type: "permission.done", id: e.id });
        return;
      case "usage":
        emit({ type: "usage", turn, usage: { kind: "turn", raw: e.usage } });
        return;
      case "extra-usage":
        emit({ type: "usage", turn, usage: { kind: "compaction", costUsd: e.costUsd, model: e.model, engine: e.engine, ...(e.inRun ? { inRun: true } : {}), raw: e.tokens } });
        return;
      case "rate-limits":
        emit({ type: "usage", turn, usage: { kind: "turn", rateLimits: e.rateLimits } });
        return;
      case "blocked":
        emit({ type: "session", state: "blocked", since: e.since });
        return;
      case "session":
        // Rule 6: a turn that died with the old session still ends.
        if (e.restarted) end("error", { error: { kind: "unavailable", message: "Claude Code's session started again" } });
        emit({ type: "session", state: e.restarted ? "restarted" : "ready" });
        return;
      case "warning":
        emit({ type: "notice", level: "warning", text: e.text });
        return;
    }
  };
  const off = engine.onEvent(onCc);

  const session: CcEngineSession = {
    caps,
    cancel(id) {
      if (!engine.cancel(id)) return false;
      waiting.delete(id);
      sent.delete(id);
      return true;
    },
    send(message) {
      const again = sent.get(message.id);
      if (again) return again;
      if (closed) return Promise.reject(new EngineError("unavailable", "the engine session is closed"));
      if (message.parts.some((p) => p.type === "image")) return Promise.reject(new EngineError("protocol", "Claude Code takes images as files here (caps.images: path)"));
      // Logged before (a send from an earlier session of this engine): delivered, never again.
      if (engine.known(message.id) === "done") {
        const before = Promise.resolve<EngineAccepted>({ accepted: "before", turn: null });
        sent.set(message.id, before);
        return before;
      }
      const accepted = new Promise<EngineAccepted>((resolve, reject) => waiting.set(message.id, { resolve, reject })).finally(() => waiting.delete(message.id));
      sent.set(message.id, accepted);
      engine.enqueue(ccText(message), message.id);
      if (parked && launch.wake) {
        parked = false;
        launch.wake(bot).catch(() => {}); // a start that fails says so through the launcher's own note
      }
      // Nothing to type (only blank text): the inbox took nothing.
      if (engine.known(message.id) === null) waiting.get(message.id)?.reject(new EngineError("undelivered", "the message has no text"));
      return accepted;
    },
    async interrupt() {
      if (!turn || closed) return;
      const stopping = turn;
      const ended = new Promise<void>((resolve) => stops.push(resolve));
      let failed = "";
      const timers: Array<ReturnType<typeof setTimeout>> = [];
      const after = (ms: number) => new Promise<void>((resolve) => timers.push(setTimeout(resolve, ms)));
      const launched = launch.interrupt(bot).then(
        () => after(options.stopGraceMs ?? STOP_GRACE_MS),
        (error: Error) => {
          failed = error.message;
        },
      );
      // A stop always ends the turn: when Claude Code's own end does not come in time (an interrupt it never acted on,
      // a hook that never ran, a launcher that never returned), the turn ends here as stopped. Its late end, if any,
      // finds no turn.
      await Promise.race([ended, launched, after(options.stopLimitMs ?? STOP_LIMIT_MS)]);
      for (const t of timers) clearTimeout(t);
      if (turn === stopping) end("stopped", { detail: failed ? `could not stop Claude Code: ${failed}` : "Claude Code did not confirm the stop" });
    },
    on(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    async close() {
      if (closed) return;
      closed = true;
      off();
      for (const w of [...waiting.values()]) w.reject(new EngineError("unavailable", "the engine session closed"));
      const s = stops;
      stops = [];
      for (const stop of s) stop();
      listeners.clear();
    },
  };
  // Idle-stop: only with nothing unfinished on the memory side (no turn, nothing queued or being typed); the runtime
  // then checks its own side (sdk-runtime.ts / launch.ts park).
  if (launch.park)
    session.park = async () => {
      if (closed || turn || !engine.quiet() || engine.queued > 0) return false;
      const ok = await launch.park!(bot);
      if (!ok || closed) return ok;
      // A message came while it was stopping: it starts again at once.
      if (engine.queued > 0) {
        await launch.wake?.(bot).catch(() => {});
        return false;
      }
      parked = true;
      return true;
    };
  // Optional methods exactly as the capabilities say (contract.ts capsMismatch).
  if (caps.permissions === "ask")
    session.permission = async (id, answer) => {
      const ok = launch.answer?.(bot, id, answer.allow ? { behavior: "allow", ...(answer.input ? { updatedInput: answer.input } : {}) } : { behavior: "deny", message: answer.message });
      if (!ok) throw new EngineError("protocol", `no tool call waits under ${id}`);
    };
  if (caps.configure)
    session.configure = async (run) => {
      engine.setRun(run);
    };
  return session;
}
