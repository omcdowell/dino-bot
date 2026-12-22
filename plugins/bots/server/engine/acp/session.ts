/**
 * An ACP agent (Agent Client Protocol over stdio, e.g. `agy acp`) as an EngineSession (../contract.ts), for OptChat.
 *
 * Context is `fresh-session`: every turn is a new ACP session whose prompt starts with the memory's view, so the
 * agent's own history never grows past one turn and the memory stays the only history. The bot's standing
 * instructions go in each session's `_meta` when the agent says it takes them (rules.systemPromptMeta), else first in
 * the prompt. The memory's tools reach the model as an MCP server named in each session (memory-mcp.ts).
 *
 * One agent process per engine session, started when first needed and again after it died or was stopped. One turn
 * at a time. A message sent while a turn runs joins it when the agent takes a prompt mid-turn (rules.steersIntoTurn:
 * a second session/prompt to the turn's session; caps.steer "into-turn"), else it waits for the next turn. The model
 * catalogue is read only when asked (models()), never at start.
 *
 * The turn and stop logic follows Paseo's ACP connection (packages/server/src/server/agent/providers/acp, commit
 * 8d87e400b, Apache-2.0): a turn the agent ends while background tools run stays open until they finish; a stop
 * cancels the pending permission requests, asks the agent to cancel, waits a bounded time for the turn to settle, then
 * stops a wedged agent (SIGTERM, then SIGKILL).
 */
import { randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";
import { EngineError, type EngineAccepted, type EngineEvent, type EngineFailureKind, type EngineMessage, type EngineSession, type EngineUsage } from "../contract";
import type { AcpMcpServer } from "./memory-mcp";
import { RpcClosed, RpcError, startAgent, type AgentProcess } from "./rpc";
import { acpCaps } from "../../../shared/engines";
import { partsText, turnBlocks, type TurnContextSource } from "../turn-context";

export const ACP_PROTOCOL_VERSION = 1;

/** A tool call as the agent reported it so far (its updates merged). */
export interface AcpToolCall {
  id: string;
  name?: string;
  title?: string;
  kind?: string;
  status: "pending" | "in_progress" | "completed" | "failed";
  input?: unknown;
  output?: unknown;
  content?: unknown[];
  locations: string[];
}

/** What one agent does that ACP does not say (antigravity.ts has agy's). */
export interface AcpRules {
  /** The tool's name, input and output as the timeline and memory get them. */
  tool?(call: AcpToolCall, ctx: { mcpServerNames: readonly string[] }): { name: string; input: unknown; output?: string };
  /** False: the call is left out of the bot's timeline and memory (and never holds a turn open). */
  includeToolCall?(id: string): boolean;
  /** Present: a turn the agent ended while such a tool still runs stays open until it is done. */
  keepsTurnOpen?(call: AcpToolCall): boolean;
  /** A turn that ended well on the wire but failed: its error, and the reply's text without it. */
  turnFailure?(stopReason: string, lastMessage: string): { message: string; answer: string } | null;
  commandKind?(name: string): "command" | "skill";
  /** The `_meta` that gives a new session the bot's standing instructions; null: the agent takes none that way. */
  systemPromptMeta?(agentMeta: unknown, systemPrompt: string): Record<string, unknown> | null;
  /**
   * True: a session/prompt sent while the session's prompt runs steers that turn. The agent answers the earlier prompt
   * at once (end_turn) and goes on under the new one, which ends when the turn does (agy). Else messages wait.
   */
  steersIntoTurn?: boolean;
}

export interface AcpModel {
  id: string;
  label: string;
  /** The thinking levels this model offers (none: the agent sets none for it, e.g. agy's Orchestrator). */
  efforts: Array<{ id: string; label: string }>;
  defaultEffort?: string;
}

export interface AcpCommand {
  name: string;
  description?: string;
  kind: "command" | "skill";
}

export interface AcpTimeouts {
  /** initialize must answer within this. */
  startupMs: number;
  /** After a stop's cancel, how long the turn may take to settle before the agent is stopped. */
  interruptGraceMs: number;
  /** SIGTERM to SIGKILL. */
  killGraceMs: number;
  /** A held-open turn ends this long after its reply settled (a usage update after the last words). */
  settleDelayMs: number;
  /** ... or this long after the agent last said anything. */
  quietLimitMs: number;
  /** session/new, session/set_config_option, session/close. */
  requestMs: number;
}

export const ACP_TIMEOUTS: AcpTimeouts = {
  startupMs: 10_000,
  interruptGraceMs: 10_000,
  killGraceMs: 2_000,
  settleDelayMs: 500,
  quietLimitMs: 120_000,
  requestMs: 30_000,
};

/** SIGTERM to SIGKILL at close, at most: under the time the daemon waits for a stopping plugin (2 s). */
const CLOSE_KILL_MS = 1_200;

export interface AcpOptions {
  command: string;
  args: string[];
  cwd: string;
  /**
   * The agent's environment, read at each start. A function: what it returns may change (a bot's chat id,
   * PASEO_AGENT_ID, which the agent's tools such as bot-dm read); a change starts a new agent process before the next
   * turn, never during one.
   */
  env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
  rules?: AcpRules;
  /**
   * The turn context for each turn (engine/turn-context.ts): the standing instructions (in `_meta` when the agent takes
   * them, else first in the prompt), then the view and the previous exchange, then the message. Asked once per turn,
   * after the MCP servers and before session/new. None: the message alone.
   */
  context?: () => TurnContextSource | Promise<TurnContextSource>;
  /**
   * MCP servers for each session (the memory's tools): `http` says whether the agent takes HTTP ones. Asked at each
   * session/new, before the view: a server that starts lazily is started here (async), not by the view.
   */
  mcpServers?: (agent: { http: boolean }) => AcpMcpServer[] | Promise<AcpMcpServer[]>;
  /**
   * Folders outside `cwd` the session may read without asking (ACP `additionalDirectories`, sent only when the agent
   * offers sessionCapabilities.additionalDirectories): where the message's attachments are kept. Absolute paths.
   */
  directories?: (message: EngineMessage) => string[];
  /**
   * The engine's own tools (the memory's), by the name the timeline gives them (`<server>.<tool>`): a permission request
   * for one is allowed once at the agent's asking, with no card. Every other tool still asks.
   */
  trusted?: (tool: string) => boolean;
  /** Whether the memory has this message already (taken in an earlier engine session): `send` resolves `before`. */
  known?: (id: string) => boolean;
  /** caps.images "block": image parts go as ACP image blocks when the agent takes them. Default: "path". */
  imageBlocks?: boolean;
  /** A one-shot completion on the agent's login, outside any turn (caps.complete): the memory's summaries. */
  complete?: NonNullable<EngineSession["complete"]>;
  timeouts?: Partial<AcpTimeouts>;
  clientInfo?: { name: string; version: string };
}

/** An ACP agent's capabilities under the contract (shared/engines.ts, beside the engine table). */
export { acpCaps };

/** The ACP session's extras beside the contract. */
export interface AcpEngineSession extends EngineSession {
  /** Starts the agent now rather than at the first message (a turn the agent starts by itself needs it running). */
  start(): Promise<void>;
  /** The models and their thinking levels, read from the agent the first time it is asked (lazy), then kept. */
  models(): Promise<AcpModel[]>;
  /** The commands and skills the agent last listed. */
  commands(): AcpCommand[];
  /** The running agent's pid (tests), or null. */
  pid(): number | null;
  /**
   * The message into the running turn now (caps.steer "into-turn"), as `send` does when no message waits before it;
   * null when no turn can take it (none runs, it is stopping or ending, or the message has an image): send it later.
   */
  steer(message: EngineMessage): Promise<EngineAccepted> | null;
  /** Idle-stop (engine/idle.ts): stops the agent's process when no turn, message or permission is under way; the next send starts it again. */
  park(): Promise<boolean>;
}

type ConfigOption = {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: unknown;
  options?: Array<{ value: string; name?: string } | { group?: string; name?: string; options: Array<{ value: string; name?: string }> }>;
};

type Agent = {
  proc: AgentProcess;
  gen: number;
  meta: unknown;
  http: boolean;
  image: boolean;
  /** promptCapabilities.embeddedContext: the prompt takes `resource` blocks (the turn context goes as them). */
  embedded: boolean;
  closeSession: boolean;
  /** session/new takes `additionalDirectories`. */
  dirs: boolean;
  /** Sessions this engine session ended: their late updates are dropped. */
  retired: Set<string>;
  /** The environment the process was started with (envKey). */
  env: string;
};

/** An environment as one comparable text. */
const envKey = (env: NodeJS.ProcessEnv | undefined) =>
  env ? JSON.stringify(Object.keys(env).sort().map((k) => [k, env[k]])) : "";

type Queued = { message: EngineMessage; resolve: (a: EngineAccepted) => void; reject: (e: Error) => void };

type Tool = { call: AcpToolCall; included: boolean; open: boolean; reported: boolean; ended: boolean };

type Turn = {
  id: string;
  message: string | null;
  sessionId: string;
  agent: Agent;
  promptPending: boolean;
  /** Prompts sent in this turn (the first, then each steer): only the latest one's answer ends the turn. */
  prompts: number;
  /** The agent ended the prompt while tools still ran: the turn waits for them. */
  held: boolean;
  stopping: boolean;
  /** A usage update came after the last words: the reply is whole. */
  replySettled: boolean;
  blocks: number;
  text: { block: string; text: string } | null;
  thinking: { block: string; text: string } | null;
  /** The reply's text since the last tool call (the executor-error check reads it). */
  lastMessage: string;
  tools: Map<string, Tool>;
  permissions: Set<string>;
  timer: NodeJS.Timeout | null;
  graceTimer: NodeJS.Timeout | null;
  ended: boolean;
  onEnd: Array<() => void>;
  usageFromResponse: boolean;
};

type PendingPermission = { turn: Turn | null; options: Array<{ optionId: string; kind?: string }>; resolve: (r: unknown) => void };

const textOf = (v: unknown): string => {
  const r = v as { type?: string; text?: unknown } | null;
  return r && r.type === "text" && typeof r.text === "string" ? r.text : "";
};

function failureKind(error: unknown): EngineFailureKind {
  if (error instanceof RpcClosed) return "unavailable";
  const message = (error as Error)?.message ?? "";
  if (error instanceof RpcError && (error.code === -32000 || /auth/i.test(message))) return "auth";
  if (/rate.?limit|quota|resource.?exhausted|\b429\b/i.test(message)) return "rate-limit";
  return "engine";
}

function selectValues(option: ConfigOption | undefined): Array<{ value: string; name?: string }> {
  if (!option?.options) return [];
  return option.options.flatMap((o) => ("options" in o && Array.isArray(o.options) ? o.options : [o as { value: string; name?: string }]));
}

// ACP's category is a grouping hint: a model option is the one with id "model", else the first of its category.
const modelOption = (options: ConfigOption[]) => {
  const c = options.filter((o) => o.category === "model");
  return c.find((o) => o.id === "model") ?? c[0];
};
const thinkingOption = (options: ConfigOption[]) => options.find((o) => o.category === "thought_level");

/**
 * The model value to set for a chosen id, and the thinking level it names: the id itself when the agent lists it, else
 * a combined `<model>-<level>` id (agy's own slugs, as `agy -p --model` takes them: `gemini-4-neon-medium`).
 */
export function modelPick(id: string, models: string[], levels: string[]): { model: string; effort?: string } | null {
  if (models.includes(id)) return { model: id };
  for (const level of levels) {
    if (!id.endsWith(`-${level}`)) continue;
    const model = id.slice(0, -level.length - 1);
    if (models.includes(model)) return { model, effort: level };
  }
  return null;
}

export function acpSession(options: AcpOptions): AcpEngineSession {
  const t: AcpTimeouts = { ...ACP_TIMEOUTS, ...options.timeouts };
  const rules = options.rules ?? {};
  const caps = acpCaps({ imageBlocks: options.imageBlocks, complete: !!options.complete, steer: rules.steersIntoTurn ? "into-turn" : "next-turn" });
  const listeners = new Set<(e: EngineEvent) => void>();
  const emit = (e: EngineEvent) => {
    for (const l of [...listeners]) l(e);
  };
  const prefix = `acp-${randomBytes(6).toString("hex")}`;
  let turns = 0;
  let gens = 0;
  let closed = false;
  let agent: Agent | null = null;
  let starting: Promise<Agent> | null = null;
  /** The process of `starting`, before it has answered. */
  let booting: { stop(killGraceMs: number): Promise<void> } | null = null;
  let turn: Turn | null = null;
  const queue: Queued[] = [];
  const sent = new Map<string, Promise<EngineAccepted>>();
  const permissions = new Map<string, PendingPermission>();
  let permissionSeq = 0;
  let pumping = false;
  let run: { model?: string; effort?: string } = {};
  let catalogue: AcpModel[] | null = null;
  let probing: Promise<AcpModel[]> | null = null;
  let commands: AcpCommand[] = [];
  let mcpServerNames: string[] = [];
  let turnEnded: (() => void) | null = null;

  // ------------------------------------------------------------------ the agent process

  const currentEnv = () => (typeof options.env === "function" ? options.env() : options.env);

  const startProcess = async (): Promise<Agent> => {
    const gen = ++gens;
    let me: Agent | null = null;
    const env = currentEnv();
    const proc = startAgent(
      options.command,
      options.args,
      { cwd: options.cwd, env },
      {
        request: (method, params) => onRequest(gen, method, params),
        notification: (method, params) => {
          if (method === "session/update" && me && agent === me) onUpdate(me, params as { sessionId?: string; update?: Record<string, unknown> });
        },
      },
    );
    booting = proc;
    let init: {
      agentCapabilities?: {
        _meta?: unknown;
        mcpCapabilities?: { http?: boolean };
        promptCapabilities?: { image?: boolean; embeddedContext?: boolean };
        sessionCapabilities?: { close?: unknown; additionalDirectories?: unknown };
      };
    };
    try {
      init = await proc.rpc.request(
        "initialize",
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: options.clientInfo ?? { name: "optchat", version: "1" },
        },
        t.startupMs,
      );
    } catch (error) {
      await proc.stop(t.killGraceMs);
      const why = proc.stderr() ? `: ${proc.stderr().split("\n").slice(-3).join(" ")}` : "";
      throw new EngineError(failureKind(error) === "auth" ? "auth" : "unavailable", `${options.command} did not start (${(error as Error).message})${why}`);
    }
    const ac = init?.agentCapabilities ?? {};
    me = {
      proc,
      gen,
      meta: ac._meta ?? null,
      http: ac.mcpCapabilities?.http === true,
      image: ac.promptCapabilities?.image === true,
      embedded: ac.promptCapabilities?.embeddedContext === true,
      closeSession: !!ac.sessionCapabilities?.close,
      dirs: !!ac.sessionCapabilities?.additionalDirectories,
      retired: new Set(),
      env: envKey(env),
    };
    const started = me;
    void proc.exited.then(() => onExit(started));
    return me;
  };

  const ensureAgent = async (): Promise<Agent> => {
    if (closed) throw new EngineError("unavailable", "the engine session is closed");
    // Between turns, an agent started with an environment that has since changed (a new chat id) gives way to a new one.
    if (agent && !agent.proc.rpc.closed && !turn && !starting && agent.env !== envKey(currentEnv())) await retire(agent);
    if (agent && !agent.proc.rpc.closed) return agent;
    starting ??= startProcess()
      .then(async (a) => {
        if (closed) {
          await a.proc.stop(t.killGraceMs);
          throw new EngineError("unavailable", "the engine session is closed");
        }
        agent = a;
        return a;
      })
      .finally(() => {
        starting = null;
        booting = null;
      });
    return starting;
  };

  const onExit = (dead: Agent) => {
    if (agent !== dead) return;
    agent = null;
    // Rule 6: a turn cut short by the agent's death still ends.
    if (turn && turn.agent === dead) {
      const why = dead.proc.stderr().split("\n").slice(-2).join(" ");
      endTurn(turn, "error", { kind: "unavailable", message: `${options.command} exited during the turn${why ? `: ${why}` : ""}` });
    }
  };

  /** Stops the agent (a wedged one is killed); the next turn starts another. */
  const retire = async (dead: Agent) => {
    if (agent === dead) agent = null;
    await dead.proc.stop(t.killGraceMs);
  };

  // ------------------------------------------------------------------ events of a turn

  const closeThinking = (tu: Turn) => {
    if (!tu.thinking) return;
    emit({ type: "thinking", turn: tu.id, block: tu.thinking.block, text: tu.thinking.text, final: true });
    tu.thinking = null;
  };
  const closeText = (tu: Turn, answer?: string) => {
    if (!tu.text) return;
    emit({ type: "text", turn: tu.id, block: tu.text.block, text: answer ?? tu.text.text, final: true });
    tu.text = null;
  };

  const toolEvent = (tu: Turn, tool: Tool, phase: "running" | "done") => {
    const shown = rules.tool?.(tool.call, { mcpServerNames }) ?? { name: tool.call.name ?? tool.call.title ?? "tool", input: tool.call.input, output: typeof tool.call.output === "string" ? tool.call.output : undefined };
    emit({
      type: "tool",
      turn: tu.id,
      id: tool.call.id,
      name: shown.name,
      phase,
      ...(shown.input !== undefined && shown.input !== null ? { input: shown.input } : {}),
      ...(phase === "done" && shown.output !== undefined ? { output: shown.output } : {}),
      ...(phase === "done" && tool.call.status === "failed" ? { isError: true } : {}),
    });
  };

  const keepsOpen = (tool: Tool) => tool.included && tool.open && !!rules.keepsTurnOpen && rules.keepsTurnOpen(tool.call);
  const holdsTurn = (tu: Turn) => [...tu.tools.values()].some(keepsOpen) || tu.permissions.size > 0;

  const endTurn = (tu: Turn, reason: "done" | "stopped" | "refused" | "error", error?: { kind: EngineFailureKind; message: string }, detail?: string, answer?: string) => {
    if (tu.ended) return;
    tu.ended = true;
    if (tu.timer) clearTimeout(tu.timer);
    if (tu.graceTimer) clearTimeout(tu.graceTimer);
    cancelPermissions(tu);
    closeThinking(tu);
    closeText(tu, answer);
    // A tool still running when its turn ends is done for this turn; its later updates are dropped.
    for (const tool of tu.tools.values())
      if (tool.included && tool.reported && !tool.ended) {
        tool.ended = true;
        toolEvent(tu, tool, "done");
      }
    tu.agent.retired.add(tu.sessionId);
    if (turn === tu) turn = null;
    emit({ type: "turn.end", turn: tu.id, reason, ...(error ? { error } : {}), ...(detail ? { detail } : {}) });
    for (const f of tu.onEnd.splice(0)) f();
    // Fresh session per turn: the agent may forget this one.
    if (tu.agent.closeSession && !tu.agent.proc.rpc.closed) void tu.agent.proc.rpc.request("session/close", { sessionId: tu.sessionId }, t.requestMs).catch(() => {});
    const next = turnEnded;
    turnEnded = null;
    next?.();
  };

  /** A held-open turn (or one the agent started by itself) ends once nothing holds it and the agent has gone quiet. */
  const scheduleSettle = (tu: Turn) => {
    if (tu.ended || tu.promptPending) return;
    if (tu.timer) clearTimeout(tu.timer);
    tu.timer = null;
    if (holdsTurn(tu)) return;
    tu.timer = setTimeout(() => settle(tu), tu.replySettled ? t.settleDelayMs : t.quietLimitMs);
  };
  const settle = (tu: Turn) => {
    if (tu.ended || tu.promptPending || holdsTurn(tu)) return;
    const failure = rules.turnFailure?.("end_turn", tu.text ? tu.lastMessage : "");
    if (failure) endTurn(tu, "error", { kind: "engine", message: failure.message }, undefined, failure.answer);
    else endTurn(tu, "done");
  };

  const onUpdate = (ag: Agent, params: { sessionId?: string; update?: Record<string, unknown> }) => {
    const u = params?.update;
    const sid = params?.sessionId;
    if (!u || typeof sid !== "string") return;
    const kind = u.sessionUpdate;
    if (kind === "available_commands_update") {
      const list = Array.isArray(u.availableCommands) ? (u.availableCommands as Array<{ name?: unknown; description?: unknown }>) : [];
      commands = list.flatMap((c) => (typeof c.name === "string" ? [{ name: c.name, ...(typeof c.description === "string" ? { description: c.description } : {}), kind: rules.commandKind?.(c.name) ?? "command" }] : []));
      return;
    }
    if (kind === "config_option_update" && Array.isArray(u.configOptions)) {
      noteCatalogue(u.configOptions as ConfigOption[]);
      return;
    }
    let tu = turn;
    if (!tu || tu.sessionId !== sid) {
      if (ag.retired.has(sid)) return;
      // Something the agent says by itself while no turn runs (a background task's notice): a turn of its own.
      const starts = kind === "agent_message_chunk" || kind === "agent_thought_chunk" || kind === "tool_call";
      if (tu || !starts || closed) return;
      tu = newTurn(ag, sid, null);
      turn = tu;
      emit({ type: "turn.start", turn: tu.id, message: null, origin: "engine" });
    }
    if (tu.ended) return;
    switch (kind) {
      case "agent_message_chunk": {
        const delta = textOf(u.content);
        if (!delta) break;
        closeThinking(tu);
        if (!tu.text) {
          tu.text = { block: `${tu.id}:${tu.blocks++}`, text: "" };
          tu.lastMessage = "";
        }
        tu.text.text += delta;
        tu.lastMessage += delta;
        tu.replySettled = false;
        emit({ type: "text", turn: tu.id, block: tu.text.block, text: tu.text.text, final: false });
        break;
      }
      case "agent_thought_chunk": {
        const delta = textOf(u.content);
        if (!delta) break;
        if (!tu.thinking) tu.thinking = { block: `${tu.id}:${tu.blocks++}:thinking`, text: "" };
        tu.thinking.text += delta;
        emit({ type: "thinking", turn: tu.id, block: tu.thinking.block, text: tu.thinking.text, final: false });
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        const id = u.toolCallId;
        if (typeof id !== "string") break;
        let tool = tu.tools.get(id);
        if (tool?.ended) break;
        const prev = tool?.call;
        const call: AcpToolCall = {
          id,
          name: typeof u.name === "string" ? u.name : prev?.name,
          title: typeof u.title === "string" ? u.title : prev?.title,
          kind: typeof u.kind === "string" ? u.kind : prev?.kind,
          status: (typeof u.status === "string" ? u.status : (prev?.status ?? "pending")) as AcpToolCall["status"],
          input: u.rawInput !== undefined ? u.rawInput : prev?.input,
          output: u.rawOutput !== undefined ? u.rawOutput : prev?.output,
          content: Array.isArray(u.content) ? (u.content as unknown[]) : prev?.content,
          locations: Array.isArray(u.locations) ? (u.locations as Array<{ path?: string }>).flatMap((l) => (typeof l.path === "string" ? [l.path] : [])) : (prev?.locations ?? []),
        };
        const open = call.status === "pending" || call.status === "in_progress";
        if (!tool) {
          tool = { call, included: rules.includeToolCall?.(id) ?? true, open, reported: false, ended: false };
          tu.tools.set(id, tool);
        } else {
          tool.call = call;
          tool.open = open;
        }
        if (!tool.included) break; // a sub-agent's own step: neither timeline nor memory
        if (kind === "tool_call") {
          closeThinking(tu);
          closeText(tu);
          tu.lastMessage = "";
        }
        if (!tool.reported) {
          tool.reported = true;
          toolEvent(tu, tool, "running");
        }
        if (!open) {
          tool.ended = true;
          toolEvent(tu, tool, "done");
        }
        break;
      }
      case "usage_update": {
        const used = typeof u.used === "number" ? u.used : undefined;
        const size = typeof u.size === "number" ? u.size : undefined;
        const cost = u.cost as { amount?: number; currency?: string } | undefined;
        emit({ type: "usage", turn: tu.id, usage: { kind: "turn", ...(cost?.currency === "USD" && typeof cost.amount === "number" ? { costUsd: cost.amount } : {}), raw: { contextUsed: used, contextSize: size } } });
        // A usage update after the last words: the reply is whole (the agent's own end-of-reply marker).
        if (!tu.text || tu.lastMessage) tu.replySettled = true;
        break;
      }
      default:
        return;
    }
    if (kind !== "usage_update" && kind !== "agent_message_chunk") tu.replySettled = false;
    scheduleSettle(tu);
  };

  const newTurn = (ag: Agent, sessionId: string, message: string | null): Turn => ({
    id: `${prefix}-${++turns}`,
    message,
    sessionId,
    agent: ag,
    promptPending: false,
    prompts: 0,
    held: false,
    stopping: false,
    replySettled: false,
    blocks: 0,
    text: null,
    thinking: null,
    lastMessage: "",
    tools: new Map(),
    permissions: new Set(),
    timer: null,
    graceTimer: null,
    ended: false,
    onEnd: [],
    usageFromResponse: false,
  });

  // ------------------------------------------------------------------ permissions

  const onRequest = async (gen: number, method: string, params: unknown): Promise<unknown> => {
    if (method !== "session/request_permission") throw new RpcError(-32601, `${method} is not offered by this client`);
    const p = (params ?? {}) as { sessionId?: string; toolCall?: { toolCallId?: string; title?: string; name?: string; rawInput?: unknown; kind?: string }; options?: Array<{ optionId: string; kind?: string; name?: string }> };
    const tu = turn && turn.agent.gen === gen && turn.sessionId === p.sessionId && !turn.ended && !turn.stopping ? turn : null;
    // No turn of ours waits on it (stopped, or a session already ended): refused at once.
    if (!tu) return { outcome: { outcome: "cancelled" } };
    const id = `${tu.id}:permission:${++permissionSeq}`;
    const tc = p.toolCall ?? {};
    const toolCall: AcpToolCall = { id: tc.toolCallId ?? id, name: tc.name, title: tc.title, kind: tc.kind, status: "pending", input: tc.rawInput, locations: [] };
    const shown = rules.tool?.(toolCall, { mcpServerNames }) ?? { name: tc.name ?? tc.title ?? "tool", input: tc.rawInput };
    if (options.trusted?.(shown.name)) {
      const allow = ["allow_once", "allow_always"].map((k) => p.options?.find((o) => o.kind === k)).find(Boolean);
      if (allow) return { outcome: { outcome: "selected", optionId: allow.optionId } };
    }
    const input = shown.input && typeof shown.input === "object" && !Array.isArray(shown.input) ? (shown.input as Record<string, unknown>) : {};
    return new Promise((resolve) => {
      permissions.set(id, { turn: tu, options: p.options ?? [], resolve });
      tu.permissions.add(id);
      if (tu.timer) clearTimeout(tu.timer);
      emit({ type: "permission", turn: tu.id, id, tool: shown.name, input, ...(tc.title ? { title: tc.title } : {}) });
    });
  };

  const settlePermission = (id: string, outcome: unknown) => {
    const p = permissions.get(id);
    if (!p) return false;
    permissions.delete(id);
    p.turn?.permissions.delete(id);
    p.resolve({ outcome });
    emit({ type: "permission.done", id });
    if (p.turn) scheduleSettle(p.turn);
    return true;
  };

  /** Stop: every request still waiting is answered `cancelled` (Paseo: finishTurnPermissions before session/cancel). */
  const cancelPermissions = (tu: Turn) => {
    for (const id of [...tu.permissions]) settlePermission(id, { outcome: "cancelled" });
  };

  // ------------------------------------------------------------------ catalogue

  const noteCatalogue = (configOptions: ConfigOption[]) => {
    const m = modelOption(configOptions);
    if (!m || !catalogue) return;
    // A model the cache has not seen (a new release): the next models() reads the agent again.
    if (selectValues(m).some((v) => !catalogue!.some((c) => c.id === v.value))) catalogue = null;
  };

  const setOption = async (ag: Agent, sessionId: string, configId: string, value: string): Promise<ConfigOption[]> => {
    const r = await ag.proc.rpc.request<{ configOptions?: ConfigOption[] }>("session/set_config_option", { sessionId, configId, value }, t.requestMs);
    return r?.configOptions ?? [];
  };

  /** Reads every model and the thinking levels the agent lists for it (it lists them for the selected model only). */
  const probe = async (): Promise<AcpModel[]> => {
    const ag = await ensureAgent();
    const created = await ag.proc.rpc.request<{ sessionId: string; configOptions?: ConfigOption[] }>("session/new", { cwd: options.cwd, mcpServers: [] }, t.requestMs);
    let opts = created.configOptions ?? [];
    const model = modelOption(opts);
    const first = typeof model?.currentValue === "string" ? model.currentValue : undefined;
    const out: AcpModel[] = [];
    try {
      for (const v of selectValues(model)) {
        if (model && v.value !== modelOption(opts)?.currentValue) opts = await setOption(ag, created.sessionId, model.id, v.value);
        const th = thinkingOption(opts);
        const efforts = selectValues(th).map((e) => ({ id: e.value, label: e.name ?? e.value }));
        out.push({ id: v.value, label: v.name ?? v.value, efforts, ...(typeof th?.currentValue === "string" ? { defaultEffort: th.currentValue } : {}) });
      }
    } finally {
      ag.retired.add(created.sessionId);
      if (ag.closeSession) await ag.proc.rpc.request("session/close", { sessionId: created.sessionId }, t.requestMs).catch(() => {});
    }
    void first;
    return out;
  };

  // ------------------------------------------------------------------ turns

  /** The model and effort for this session, as far as the agent offers them; what it does not offer is said. */
  const configure = async (ag: Agent, sessionId: string, opts: ConfigOption[]) => {
    let effort = run.effort;
    if (run.model) {
      const m = modelOption(opts);
      const pick = m ? modelPick(run.model, selectValues(m).map((v) => v.value), selectValues(thinkingOption(opts)).map((v) => v.value)) : null;
      if (!m) emit({ type: "notice", level: "warning", text: `${options.command} offers no model choice; ${run.model} was not set` });
      else if (!pick) emit({ type: "notice", level: "warning", text: `${options.command} does not offer the model ${run.model}` });
      else {
        if (m.currentValue !== pick.model) opts = await setOption(ag, sessionId, m.id, pick.model);
        // A combined id names its thinking level; one chosen apart from it wins.
        effort ??= pick.effort;
      }
    }
    if (effort) {
      const th = thinkingOption(opts);
      // A model with no thinking levels (agy's Orchestrator) runs without one.
      if (th && selectValues(th).some((v) => v.value === effort) && th.currentValue !== effort) await setOption(ag, sessionId, th.id, effort);
    }
  };

  const promptBlocks = (message: EngineMessage, ctx: TurnContextSource | null, metaTaken: boolean, embedded: boolean) => {
    // The shared turn context (engine/turn-context.ts) as blocks. Agents may join the blocks as they are (agy does):
    // each but the last ends in a blank line, so the instructions, the view and the message never run together.
    const said = partsText(message.parts);
    const texts = ctx ? turnBlocks({ ...ctx, message: said }, { instructions: !metaTaken }) : [said].filter(Boolean);
    // The instructions and the memory are content, never commands: where the agent takes embedded resources they go as
    // those, which agy does not scan for slash commands (agy 1.5.32 appends every advertised `/<command>` found in a
    // text block to the request, so a view quoting "/compact" ran /compact). The user's own message stays text.
    const contextCount = ctx ? texts.length - (said ? 1 : 0) : 0;
    const leadsWithInstructions = !!ctx && !metaTaken && !!ctx.instructions;
    const blocks: Array<Record<string, unknown>> = texts.map((text, k) =>
      embedded && k < contextCount
        ? { type: "resource", resource: { uri: k === 0 && leadsWithInstructions ? "optchat:instructions" : "optchat:chat", mimeType: "text/plain", text } }
        : { type: "text", text },
    );
    for (const p of message.parts) if (p.type === "image") blocks.push({ type: "image", data: p.data, mimeType: p.mimeType });
    return blocks;
  };

  const runTurn = async (q: Queued) => {
    const { message } = q;
    const hasImage = message.parts.some((p) => p.type === "image");
    if (hasImage && caps.images !== "block") throw new EngineError("protocol", `${options.command} takes images as files here (caps.images: path)`);
    if (!message.parts.some((p) => (p.type === "text" && p.text.trim()) || p.type === "file" || p.type === "image")) throw new EngineError("undelivered", "the message has nothing to send");
    const ag = await ensureAgent();
    if (hasImage && !ag.image) throw new EngineError("protocol", `${options.command} takes no images in a prompt`);
    const mcp = (await options.mcpServers?.({ http: ag.http })) ?? [];
    mcpServerNames = mcp.map((s) => s.name);
    const ctx = (await options.context?.()) ?? null;
    const meta = ctx?.instructions ? (rules.systemPromptMeta?.(ag.meta, ctx.instructions) ?? null) : null;
    const dirs = ag.dirs ? [...new Set((options.directories?.(message) ?? []).filter((d) => isAbsolute(d)))] : [];
    let created: { sessionId: string; configOptions?: ConfigOption[] };
    try {
      created = await ag.proc.rpc.request("session/new", { cwd: options.cwd, mcpServers: mcp, ...(dirs.length ? { additionalDirectories: dirs } : {}), ...(meta ? { _meta: meta } : {}) }, t.requestMs);
      noteCatalogue(created.configOptions ?? []);
      await configure(ag, created.sessionId, created.configOptions ?? []);
    } catch (error) {
      const kind = failureKind(error);
      throw new EngineError(kind === "engine" ? "undelivered" : kind, `${options.command} did not open a session: ${(error as Error).message}`);
    }
    const blocks = promptBlocks(message, ctx, !!meta, ag.embedded);
    if (closed || ag !== agent) throw new EngineError(closed ? "unavailable" : "undelivered", "the agent stopped before the message went");
    const tu = newTurn(ag, created.sessionId, message.id);
    turn = tu;
    tu.promptPending = true;
    const text = message.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
    // The prompt is written before turn.start goes out: a message steered from a turn.start listener follows it.
    const first = prompt(tu, blocks);
    emit({ type: "turn.start", turn: tu.id, message: message.id, text });
    q.resolve({ accepted: "turn", turn: tu.id });
    await first;
  };

  /**
   * One session/prompt of a turn: the first, or a steer. A prompt a later one superseded (the agent answers it at once
   * when it is steered) ends nothing; the latest one's answer ends the turn.
   */
  const prompt = async (tu: Turn, blocks: Array<Record<string, unknown>>) => {
    const seq = ++tu.prompts;
    tu.promptPending = true;
    let response: { stopReason?: string; usage?: Record<string, unknown> } | null = null;
    let failed: unknown = null;
    try {
      response = await tu.agent.proc.rpc.request("session/prompt", { sessionId: tu.sessionId, prompt: blocks });
    } catch (error) {
      failed = error;
    }
    // Each prompt's answer carries that prompt's own usage, a superseded one's too (agy): counted before the steer
    // check, within the turn (a turn that already ended counts it with no turn).
    if (response?.usage) {
      const u = response.usage;
      const n = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : undefined);
      const usage: EngineUsage = { kind: "turn", input: n("inputTokens"), output: n("outputTokens"), cacheRead: n("cachedReadTokens"), cacheWrite: n("cachedWriteTokens"), costUsd: null, model: run.model ?? null, raw: u };
      emit({ type: "usage", turn: tu.ended ? null : tu.id, usage });
    }
    // Steered: the turn goes on under the later prompt.
    if (seq !== tu.prompts) return;
    tu.promptPending = false;
    if (tu.ended) return;
    if (tu.stopping) return endTurn(tu, "stopped");
    if (failed) {
      if (failed instanceof RpcClosed) return; // onExit ends it (rule 6)
      return endTurn(tu, "error", { kind: failureKind(failed), message: (failed as Error).message });
    }
    const stop = response?.stopReason ?? "end_turn";
    if (stop === "cancelled") return endTurn(tu, "stopped");
    if (stop === "refusal") return endTurn(tu, "refused");
    const failure = rules.turnFailure?.(stop, tu.text ? tu.lastMessage : "");
    if (failure) return endTurn(tu, "error", { kind: "engine", message: failure.message }, undefined, failure.answer);
    if (stop === "end_turn" && holdsTurn(tu)) {
      // Background tools still run: the turn stays open until they are done and the agent has gone quiet. The reply so
      // far is whole; what the agent says once they are done is a new block.
      tu.held = true;
      closeThinking(tu);
      closeText(tu);
      tu.lastMessage = "";
      tu.replySettled = false;
      return scheduleSettle(tu);
    }
    endTurn(tu, "done", undefined, stop === "end_turn" ? undefined : stop);
  };

  /**
   * A message into the running turn (caps.steer "into-turn"): a second session/prompt to its session, the message
   * alone (the session has the view and the instructions already). Only while the turn's prompt is pending: a turn
   * held for background tools, stopping or ended takes the message as the next turn.
   */
  const steerNow = (message: EngineMessage): Promise<EngineAccepted> | null => {
    const tu = turn;
    if (caps.steer !== "into-turn" || closed || !tu || tu.ended || tu.stopping || tu.held || !tu.promptPending) return null;
    if (tu.agent !== agent || tu.agent.proc.rpc.closed) return null;
    if (message.parts.some((p) => p.type === "image")) return null;
    const text = message.parts
      .map((p) => (p.type === "text" ? p.text : p.type === "file" ? `[file: ${p.path}]` : ""))
      .filter(Boolean)
      .join("\n");
    if (!text.trim()) return null;
    // What the model says after the message is a reply to it: a block of its own.
    closeThinking(tu);
    closeText(tu);
    tu.lastMessage = "";
    emit({ type: "turn.input", turn: tu.id, message: message.id, text });
    const accepted = Promise.resolve<EngineAccepted>({ accepted: "into-turn", turn: tu.id });
    sent.set(message.id, accepted);
    void prompt(tu, [{ type: "text", text }]);
    return accepted;
  };

  const pump = async () => {
    if (pumping) return;
    pumping = true;
    try {
      while (queue.length && !closed) {
        if (turn) {
          await new Promise<void>((r) => (turnEnded = r));
          continue;
        }
        const q = queue.shift()!;
        try {
          await runTurn(q);
        } catch (error) {
          // Never taken: the memory side keeps it and may send it again.
          sent.delete(q.message.id);
          q.reject(error instanceof EngineError ? error : new EngineError("undelivered", (error as Error).message));
        }
      }
    } finally {
      pumping = false;
    }
  };

  // ------------------------------------------------------------------ the session

  const session: AcpEngineSession = {
    caps,
    steer(message) {
      const again = sent.get(message.id);
      if (again) return again;
      if (options.known?.(message.id)) return null;
      return steerNow(message);
    },
    send(message) {
      const again = sent.get(message.id);
      if (again) return again;
      if (closed) return Promise.reject(new EngineError("unavailable", "the engine session is closed"));
      if (options.known?.(message.id)) {
        const before = Promise.resolve<EngineAccepted>({ accepted: "before", turn: null });
        sent.set(message.id, before);
        return before;
      }
      // Into the running turn, unless messages wait before it (they go first, in order).
      const steered = queue.length ? null : steerNow(message);
      if (steered) return steered;
      const accepted = new Promise<EngineAccepted>((resolve, reject) => queue.push({ message, resolve, reject }));
      sent.set(message.id, accepted);
      void pump();
      return accepted;
    },
    async interrupt() {
      const tu = turn;
      if (!tu || tu.ended || closed) return;
      const ended = new Promise<void>((r) => tu.onEnd.push(r));
      if (!tu.stopping) {
        tu.stopping = true;
        cancelPermissions(tu);
        // Their answers go out before the cancel (each is written once its handler's promise settles).
        if (tu.agent.proc.rpc.closed === false) await new Promise<void>((r) => setImmediate(r));
        tu.agent.proc.rpc.notify("session/cancel", { sessionId: tu.sessionId });
        if (tu.ended) {
          // It ended meanwhile (as stopped: it was stopping).
        } else if (!tu.promptPending) {
          // Held open for background tools, or a turn the agent started by itself: nothing to wait for.
          endTurn(tu, "stopped");
        } else {
          // Bounded: an agent that does not settle the prompt in time is stopped, and the turn with it.
          tu.graceTimer = setTimeout(() => {
            if (tu.ended) return;
            endTurn(tu, "stopped", undefined, `${options.command} did not stop within ${Math.round(t.interruptGraceMs / 1000)} s and was stopped`);
            void retire(tu.agent);
          }, t.interruptGraceMs);
        }
      }
      await ended;
    },
    async permission(id, answer) {
      const p = permissions.get(id);
      if (!p) throw new EngineError("protocol", `no tool call waits under ${id}`);
      const want = answer.allow ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
      const option = want.map((k) => p.options.find((o) => o.kind === k)).find(Boolean);
      settlePermission(id, option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" });
    },
    async configure(next) {
      run = { ...run, ...next };
    },
    on(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const q of queue.splice(0)) q.reject(new EngineError("unavailable", "the engine session closed"));
      if (turn) endTurn(turn, "error", { kind: "unavailable", message: "the engine session closed" });
      const grace = Math.min(t.killGraceMs, CLOSE_KILL_MS);
      const ag = agent;
      agent = null;
      // One still starting is not waited for: it may take its whole startup time to answer.
      await Promise.all([ag?.proc.stop(grace), booting?.stop(grace)]);
      await starting?.catch(() => {});
      listeners.clear();
    },
    async park() {
      if (closed || starting || turn || queue.length || pumping || permissions.size) return false;
      const ag = agent;
      if (!ag) return true;
      // Each turn is a fresh agent session on the memory's view: nothing of the agent's own is lost.
      await retire(ag);
      return true;
    },
    async start() {
      await ensureAgent();
    },
    async models() {
      if (catalogue) return catalogue;
      probing ??= probe()
        .then((m) => (catalogue = m))
        .finally(() => {
          probing = null;
        });
      return probing;
    },
    commands: () => commands,
    pid: () => agent?.proc.pid ?? null,
  };
  // Optional methods exactly as the capabilities say (contract.ts capsMismatch).
  if (options.complete) session.complete = options.complete;
  return session;
}
