/**
 * pi under the engine contract, at the provider level (design OE1 section 2.5; unit U5).
 *
 * pi-optchat runs inside pi's own process, so pi cannot sit behind an EngineSession from the daemon's side. What the
 * daemon does hold is Paseo's pi provider session (paseo/.../providers/pi/agent.ts, PiRpcAgentSession), which drives
 * `pi --mode rpc` for every pi bot chat. This bench puts that real session behind the contract with a thin adapter
 * (`piSession`) and plays pi's side with a scripted pi process (`BenchPi`), so the conformance suite checks what a pi
 * bot's chat reports, exactly as it does for Claude Code and Antigravity.
 *
 * The adapter is test-only (no shipping code reads it): each mapping is what U10 (pi fully behind the contract) would
 * start from, and every place where it has to make up for the provider session is a stated difference in PI_CAPS or in
 * the U5 report, never a hidden one:
 *   - turn ids: Paseo gives a turn it started a random id; a turn pi starts by itself (an autonomous run) has none, so
 *     the adapter names it (`pi-<session>-<n>`). Rule 5 holds only through the adapter.
 *   - text and thinking: Paseo forwards pi's deltas; the adapter keeps the whole text so far (rule 2). Paseo drops
 *     pi's message_end for an assistant message, so a block is final only when the next block or the turn's end comes.
 *   - the ack: the echo of the person's message (Paseo's pi extension marks it with its pi entry id, and the provider
 *     adds the clientMessageId), the same for a prompt and a steer.
 *   - the same id twice: dropped by the adapter within a session; across sessions nothing below Paseo's agent manager
 *     knows a message id (no `reopen` here).
 */
import { randomBytes } from "node:crypto";
import { PI_CAPS } from "../shared/engines";
import { EngineError, type EngineAccepted, type EngineCaps, type EngineEvent, type EngineMessage, type EngineSession } from "../server/engine/contract";

// Paseo's server sources are loaded by a path in a variable (as test/engines.test.ts loads pi-optchat's), so this
// plugin's tsc does not type-check them under its own settings. The types below are the part of Paseo's AgentSession
// and AgentStreamEvent (agent-sdk-types.ts) the adapter reads.
const PASEO_AGENT = "../../../paseo/packages/server/src/server/agent";

type PiPart = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type PiUsage = { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; totalCostUsd?: number };
type PiItem =
  | { type: "user_message"; text: string; clientMessageId?: string }
  | { type: "assistant_message"; text: string; messageId?: string }
  | { type: "reasoning"; text: string }
  | { type: "tool_call"; callId: string; name: string; status: string; detail?: unknown; error?: unknown }
  | { type: "notification"; level?: string; message: string }
  | { type: string };
type PiStreamEvent =
  | { type: "turn_started" | "turn_completed" | "turn_canceled"; turnId?: string }
  | { type: "turn_failed"; turnId?: string; error: string }
  | { type: "usage_updated"; turnId?: string; usage: PiUsage }
  | { type: "permission_requested"; turnId?: string; request: { title?: string; name: string } }
  | { type: "timeline"; turnId?: string; item: PiItem }
  | { type: string; turnId?: string };

/** What the adapter needs of Paseo's pi provider session (AgentSession). */
interface PiProviderSession {
  startTurn(prompt: PiPart[], options?: { clientMessageId?: string }): Promise<{ turnId: string }>;
  steerActiveTurn(prompt: PiPart[], options: { expectedTurnId: string; clientMessageId?: string }): Promise<{ status: string }>;
  interrupt(): Promise<void>;
  subscribe(callback: (event: PiStreamEvent) => void): () => void;
  setModel(modelId: string | null): Promise<void>;
  setThinkingOption(thinkingOptionId: string | null): Promise<void>;
  close(): Promise<void>;
}

/** A tool result's text: pi's result content ({content: [{type: "text", text}]}), or a string. */
function resultText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  const content = (value as { content?: Array<{ type: string; text?: string }> } | null)?.content;
  return Array.isArray(content) ? content.map((c) => c.text ?? "").join("") : undefined;
}

/** A tool result's text, from the provider's tool detail (shell, read, or an unknown tool's raw result). */
function toolOutput(detail: unknown, error: unknown): string | undefined {
  const d = (detail ?? {}) as Record<string, unknown>;
  for (const k of ["output", "content"]) {
    const t = resultText(d[k]);
    if (t !== undefined) return t;
  }
  return resultText(error);
}

/**
 * Paseo's pi provider session as an EngineSession. Image parts go as content blocks (caps.images "block"); text parts
 * are joined as Paseo joins them.
 */
export function piSession(pi: PiProviderSession, caps: EngineCaps = PI_CAPS): EngineSession {
  const prefix = `pi-${randomBytes(6).toString("hex")}`;
  const listeners = new Set<(e: EngineEvent) => void>();
  const emit = (e: EngineEvent) => {
    for (const l of [...listeners]) l(e);
  };
  const sent = new Map<string, Promise<EngineAccepted>>();
  /** Sends waiting for pi to take them (its echo), by message id. */
  const waiting = new Map<string, { resolve: (a: EngineAccepted) => void; reject: (e: Error) => void; providerTurn: string | null; into: boolean }>();
  /** Sends that run next (a steer pi refused): started when the running turn ends. */
  const queued: Array<() => void> = [];
  /** Provider turns that ended before their startTurn call returned (pi refused the prompt at once). */
  const endedEarly = new Map<string, string>();
  let closed = false;
  /** The contract's open turn, and the provider's id for it (undefined: a turn pi started by itself). */
  let turn: string | null = null;
  let providerTurn: string | undefined;
  let turnMessage: string | null = null;
  let turns = 0;
  let stops: Array<() => void> = [];
  let text: { block: string; messageId: string; text: string } | null = null;
  let thinking: { block: string; text: string } | null = null;
  let blocks = 0;

  const closeText = () => {
    if (turn && text) emit({ type: "text", turn, block: text.block, text: text.text, final: true });
    text = null;
  };
  const closeThinking = () => {
    if (turn && thinking) emit({ type: "thinking", turn, block: thinking.block, text: thinking.text, final: true });
    thinking = null;
  };
  /** Opens the contract's turn for the provider's (a message's turn, or one pi started by itself). */
  const open = (pTurn: string | undefined, message: string | null) => {
    if (turn) return turn;
    turn = `${prefix}-${++turns}`;
    providerTurn = pTurn;
    turnMessage = message;
    emit({ type: "turn.start", turn, message, ...(message ? {} : { origin: "engine" as const }) });
    return turn;
  };
  const end = (reason: "done" | "stopped" | "error", error?: string) => {
    if (!turn) return;
    closeThinking();
    closeText();
    const ended = turn;
    turn = null;
    providerTurn = undefined;
    turnMessage = null;
    emit({ type: "turn.end", turn: ended, reason, ...(error ? { error: { kind: "engine" as const, message: error } } : {}) });
    const s = stops;
    stops = [];
    for (const stop of s) stop();
    queued.shift()?.();
  };
  /** The provider's turn ended before pi took its message: never delivered, no turn. */
  const failWaiting = (pTurn: string | undefined, why: string) => {
    if (pTurn && ![...waiting.values()].some((w) => w.providerTurn === pTurn)) {
      endedEarly.set(pTurn, why);
      return true;
    }
    for (const [id, w] of waiting)
      if (!w.into && w.providerTurn === (pTurn ?? null)) {
        waiting.delete(id);
        sent.delete(id);
        w.reject(new EngineError("undelivered", why));
        return true;
      }
    return false;
  };
  /** An event of a turn: the open one, or one pi started by itself (opened here). */
  const current = (pTurn: string | undefined) => turn ?? open(pTurn, null);

  const onEvent = (ev: PiStreamEvent) => {
    const e = ev as any;
    if (closed) return;
    switch (e.type) {
      case "turn_started":
        // A turn pi started by itself: no provider turn id, no message. A message's turn opens at its echo.
        if (!e.turnId && !turn) open(undefined, null);
        return;
      case "turn_completed":
        if (!turn && failWaiting(e.turnId, "pi ended the turn before it took the message")) return;
        end("done");
        return;
      case "turn_canceled":
        if (!turn && failWaiting(e.turnId, "stopped before pi took the message")) return;
        end("stopped");
        return;
      case "turn_failed":
        if (!turn && failWaiting(e.turnId, `pi did not take the message: ${e.error}`)) return;
        end("error", e.error);
        return;
      case "usage_updated":
        emit({ type: "usage", turn: turn && e.turnId === providerTurn ? turn : null, usage: { kind: "turn", input: e.usage.inputTokens, output: e.usage.outputTokens, cacheRead: e.usage.cachedInputTokens, costUsd: e.usage.totalCostUsd ?? null, raw: e.usage } });
        return;
      case "permission_requested":
        // caps.permissions "none": pi asks no tool permissions. An extension's question (ask_user, confirm) is a Paseo
        // card the contract has no word for yet: a notice here, so it is never lost silently.
        emit({ type: "notice", level: "info", text: `pi asks: ${e.request.title ?? e.request.name}` });
        return;
      case "timeline": {
        const item = e.item as any;
        if (item.type === "user_message") {
          const id = item.clientMessageId;
          const w = id ? waiting.get(id) : undefined;
          if (!id || !w) {
            // Input pi took that no send of this session made (typed in pi, or a message of an earlier session).
            if (turn) emit({ type: "turn.input", turn, message: null, text: item.text });
            return;
          }
          waiting.delete(id);
          if (w.into && turn) {
            emit({ type: "turn.input", turn, message: id, text: item.text });
            w.resolve({ accepted: "into-turn", turn });
          } else {
            const t = open(e.turnId, id);
            if (turnMessage !== id) emit({ type: "turn.input", turn: t, message: id, text: item.text });
            w.resolve(turnMessage === id ? { accepted: "turn", turn: t } : { accepted: "into-turn", turn: t });
          }
          return;
        }
        if (item.type === "assistant_message") {
          const t = current(e.turnId);
          closeThinking();
          const messageId = item.messageId ?? "";
          if (text && text.messageId !== messageId) closeText();
          if (!text) text = { block: `${t}:${blocks++}`, messageId, text: "" };
          text.text += item.text;
          emit({ type: "text", turn: t, block: text.block, text: text.text, final: false });
          return;
        }
        if (item.type === "reasoning") {
          const t = current(e.turnId);
          if (!thinking) thinking = { block: `${t}:think${blocks++}`, text: "" };
          thinking.text += item.text;
          emit({ type: "thinking", turn: t, block: thinking.block, text: thinking.text, final: false });
          return;
        }
        if (item.type === "tool_call") {
          const t = current(e.turnId);
          closeThinking();
          closeText();
          const done = item.status === "completed" || item.status === "failed";
          emit({
            type: "tool",
            turn: t,
            id: item.callId,
            name: item.name,
            phase: done ? "done" : "running",
            input: item.detail,
            ...(done ? { output: toolOutput(item.detail, item.error) } : {}),
            ...(item.status === "failed" ? { isError: true } : {}),
          });
          return;
        }
        if (item.type === "notification") emit({ type: "notice", level: item.level === "info" ? "info" : "warning", text: item.message });
        return;
      }
      default:
        return;
    }
  };
  const off = pi.subscribe(onEvent);

  const partsOf = (message: EngineMessage) =>
    message.parts.map((p) => (p.type === "text" ? { type: "text" as const, text: p.text } : p.type === "image" ? { type: "image" as const, data: p.data, mimeType: p.mimeType } : { type: "text" as const, text: `[file: ${p.path}]` }));

  const start = async (message: EngineMessage, w: { providerTurn: string | null }) => {
    const { turnId } = await pi.startTurn(partsOf(message), { clientMessageId: message.id });
    w.providerTurn = turnId;
    const why = endedEarly.get(turnId);
    if (why !== undefined) {
      endedEarly.delete(turnId);
      throw new EngineError("undelivered", why);
    }
  };

  const session: EngineSession = {
    caps,
    send(message) {
      const again = sent.get(message.id);
      if (again) return again;
      if (closed) return Promise.reject(new EngineError("unavailable", "the engine session is closed"));
      const p = new Promise<EngineAccepted>((resolve, reject) => {
        const w = { resolve, reject, providerTurn: null as string | null, into: false };
        waiting.set(message.id, w);
        const fail = (error: unknown) => {
          waiting.delete(message.id);
          sent.delete(message.id);
          reject(error instanceof EngineError ? error : new EngineError("undelivered", (error as Error).message));
        };
        const asTurn = () => void start(message, w).catch(fail);
        if (!turn && !providerTurn) return asTurn();
        // A turn runs: pi takes the message into it (steer). Paseo refuses a steer when the turn moved on, or for a
        // slash command: then it runs as the next turn.
        w.into = true;
        void pi
          .steerActiveTurn(partsOf(message), { expectedTurnId: providerTurn ?? "", clientMessageId: message.id })
          .then((r) => {
            if (r.status === "accepted") return;
            w.into = false;
            if (turn) queued.push(asTurn);
            else asTurn();
          })
          .catch(fail);
      });
      sent.set(message.id, p);
      return p;
    },
    async interrupt() {
      if (!turn || closed) return;
      const ended = new Promise<void>((resolve) => stops.push(resolve));
      await pi.interrupt();
      await ended;
    },
    async configure(run) {
      if (run.model !== undefined) await pi.setModel(run.model);
      if (run.effort !== undefined) await pi.setThinkingOption(run.effort);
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
      waiting.clear();
      const s = stops;
      stops = [];
      for (const stop of s) stop();
      listeners.clear();
    },
  };
  return session;
}

// ---------------------------------------------------------------- pi's side, scripted

/**
 * `pi --mode rpc` with pi-optchat and Paseo's pi extension loaded, as the provider sees it: a prompt is taken (its
 * agent run starts, the person's message is echoed with its pi entry id); a steer is taken into the running turn and
 * echoed; abort ends the run with an aborted reply. `deaf`: pi refuses the prompt RPC (it never takes the message).
 * A subclass of Paseo's FakePiSession, built once Paseo's modules are loaded.
 */
async function scriptedPi() {
  const { FakePiSession } = await import(`${PASEO_AGENT}/providers/pi/test-utils/fake-pi.ts`);
  const { buildPiLaunch } = await import(`${PASEO_AGENT}/providers/pi/runtime.ts`);
  class BenchPiSession extends FakePiSession {
    /** What pi was given (prompts and steers), in order. */
    readonly given: string[] = [];
    /** The image blocks pi was given, in order (C15). */
    readonly images: Array<{ data: string; mimeType: string }> = [];
    deaf = false;
    running = false;
    private entries = 0;
    private responses = 0;
    /** The running assistant message: its id and its text so far. */
    answer: { id: string; text: string } | null = null;
    constructor(launch: unknown) {
      super(launch);
      // A model that takes images, as pi's vision models do: Paseo's pi provider forwards image blocks only then
      // (otherwise a text hint), and the engine's caps say "block".
      this.state = { ...this.state, model: { provider: "bench", id: "vision", name: "vision", input: ["text", "image"] } };
    }

    echo(text: string) {
      this.finishSubmittedUserMessage({ id: `entry-${++this.entries}`, parentId: null, text });
    }
    startRun() {
      this.running = true;
      this.emit({ type: "agent_start" });
      this.emit({ type: "turn_start" });
    }
    async prompt(message: string, images?: Array<{ type: "image"; data: string; mimeType: string }>) {
      if (this.deaf) throw new Error("pi did not answer the prompt request");
      this.given.push(message);
      for (const i of images ?? []) this.images.push({ data: i.data, mimeType: i.mimeType });
      this.prompts.push({ message, imageCount: images?.length ?? 0 });
      this.startRun();
      this.echo(message);
      return {};
    }
    async steer(message: string, images?: Array<{ type: "image"; data: string; mimeType: string }>) {
      this.steerCalls.push({ message, imageCount: images?.length ?? 0 });
      for (const i of images ?? []) this.images.push({ data: i.data, mimeType: i.mimeType });
      this.given.push(message);
      // pi takes it into the run; the echo comes once the provider has noted the steer (after this RPC's reply).
      // Real pi queues a steer and takes it at its next steering check (run start, after a tool round, or as a
      // follow-up when the run ends), so its echo - the contract's ack - can come much later than here.
      setImmediate(() => this.echo(message));
    }
    async abort() {
      await super.abort();
      if (!this.running) return;
      this.running = false;
      this.answer = null;
      this.finishTurn({ role: "assistant", content: [], stopReason: "aborted", errorMessage: "Request was aborted" });
    }
    say(parts: string[]) {
      if (!this.answer) {
        this.answer = { id: `resp-${++this.responses}`, text: "" };
        this.emit({ type: "message_start", message: { role: "assistant", content: [], responseId: this.answer.id } });
      }
      for (const p of parts) {
        const delta = p.startsWith(this.answer.text) ? p.slice(this.answer.text.length) : p;
        this.answer.text = p;
        this.emit({ type: "message_update", message: { role: "assistant", content: [], responseId: this.answer.id }, assistantMessageEvent: { type: "text_delta", delta } });
      }
    }
    think(parts: string[]) {
      let so = "";
      for (const p of parts) {
        const delta = p.startsWith(so) ? p.slice(so.length) : p;
        so = p;
        this.emit({ type: "message_update", message: { role: "assistant", content: [] }, assistantMessageEvent: { type: "thinking_delta", delta } });
      }
    }
    endAnswer() {
      if (!this.answer) return;
      this.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: this.answer.text }], responseId: this.answer.id } });
      this.answer = null;
    }
    tool(id: string, name: string, result: { output: string; isError?: boolean }) {
      this.endAnswer();
      this.emit({ type: "tool_execution_start", toolCallId: id, toolName: name, args: { what: name } });
      this.emit({ type: "tool_execution_end", toolCallId: id, toolName: name, result: { content: [{ type: "text", text: result.output }] }, isError: result.isError === true });
    }
    finish() {
      const text = this.answer?.text ?? "";
      this.endAnswer();
      this.running = false;
      this.finishTurn({ role: "assistant", content: text ? [{ type: "text", text }] : [], stopReason: "stop" });
    }
  }

  class BenchPi {
    readonly sessions: BenchPiSession[] = [];
    async startSession(input: unknown) {
      const launch = buildPiLaunch({ command: ["pi"], session: input });
      const s = new BenchPiSession(launch);
      this.sessions.push(s);
      return s;
    }
  }
  return new BenchPi();
}

const silent = { level: "silent", child: () => silent, trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} };

/** The bench the conformance suite runs (test/engine-contract.test.ts): Paseo's pi provider session over a scripted pi. */
export async function piBench(cwd: string, cleanup: Array<() => Promise<unknown>>) {
  const runtime = await scriptedPi();
  const { PiRpcAgentClient } = await import(`${PASEO_AGENT}/providers/pi/agent.ts`);
  const client = new PiRpcAgentClient({
    logger: silent as never,
    runtime,
    // The context meter's poll: never due here (C17 is not on the suite yet).
    usagePollScheduler: { schedulePoll: () => () => {} },
  });
  const provider = await client.createSession({ provider: "pi", cwd });
  const pi = runtime.sessions.at(-1)!;
  const session = piSession(provider);
  cleanup.push(async () => {
    await session.close();
    await provider.close();
  });
  const running = () => {
    if (!pi.running) throw new Error("no pi run");
  };
  return {
    session,
    noDeaf: undefined as string | undefined,
    puppet: {
      received: () => pi.given,
      images: () => pi.images,
      async say(parts: string[]) {
        running();
        pi.say(parts);
      },
      async think(parts: string[]) {
        running();
        pi.think(parts);
      },
      async tool(id: string, name: string, result: { output: string; isError?: boolean }) {
        running();
        pi.tool(id, name, result);
      },
      async finish() {
        running();
        pi.finish();
        await new Promise((r) => setImmediate(r));
      },
      async notice(_text: string) {
        // pi starts a run by itself (a follow-up an extension queued): no prompt of the provider's.
        pi.startRun();
      },
      deaf: () => void (pi.deaf = true),
    },
  };
}
