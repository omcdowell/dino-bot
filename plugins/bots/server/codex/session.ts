/**
 * Codex app-server session under OptChat's EngineSession contract (server/engine/contract.ts).
 *
 * Keeps ONE persistent Codex thread per bot (`ephemeral: false`), persisted in `<stateDir>/codex-thread.json`,
 * and resumes it with `thread/resume` across turns, idle parks, and DinoBot daemon restarts.
 *
 * OptChat memory integration:
 *   - Standing instructions (`ctx.instructions`) go into `developerInstructions` on `thread/start` and `thread/resume`.
 *   - OptChat's memory MCP server (`zoom`, `search_memory`, `date`) is passed in `config.mcp_servers.optchat` on
 *     every `thread/start` and `thread/resume`, so a daemon restart rebinds the thread to the new loopback MCP port.
 *   - OptChat's turn context (`<chat>…</chat>` and `<previous_exchange>`) is prepended when starting a fresh thread
 *     or when OptChat's log advanced outside Codex (e.g., an engine switch). On a resumed up-to-date thread, Codex
 *     continues seamlessly from its own persistent thread history.
 *   - Mid-turn steering uses `turn/steer` with `expectedTurnId`; Stop uses `turn/interrupt`.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  EngineError,
  type EngineAccepted,
  type EngineEvent,
  type EngineFailure,
  type EngineFailureKind,
  type EngineMessage,
  type EngineSession,
  type EngineUsage,
} from "../engine/contract";
import { contextText, type TurnContextSource } from "../engine/turn-context";
import type { MemoryMcp } from "../engine/acp/memory-mcp";
import { CODEX_CAPS } from "../../shared/engines";
import { classify, type Env } from "./cli";
import { connectCodexRpc, RpcError, type CodexRpcClient, type CodexRpcOptions } from "./rpc";
import { rateLimitsFromSnapshot, type CodexRateLimitSnapshotWire } from "./usage-source";

export interface PersistedThread {
  threadId: string;
  promptHash: string;
  cwd: string;
  logLength: number;
}

export interface CodexTurnContextResult {
  context: TurnContextSource;
  logLength: number;
}

export interface CodexSessionOptions {
  /** Working directory for Codex turns (the bot's folder). */
  cwd: string;
  /** Bot state directory where `codex-thread.json` is persisted. */
  stateDir: string;
  env?: Env;
  /** Ask the owner before commands/edits run instead of auto-approve (`approvalPolicy: "never"`). */
  askPermissions?: boolean;
  /** Returns OptChat's current turn context and log length before a turn starts. */
  context: () => Promise<CodexTurnContextResult>;
  /** Returns the running OptChat memory MCP server (loopback URL + bearer token). */
  mcpServer: () => Promise<{ url: string; token: string } | MemoryMcp>;
  /** True when a message id is already logged in OptChat's memory (dedup after restarts). */
  known?: (id: string) => boolean;
  /** One-shot completion for OptChat memory summaries (caps.complete). */
  complete: NonNullable<EngineSession["complete"]>;
  /** Test seam: custom RPC client factory instead of spawning `codex app-server --stdio`. */
  connect?: (opts: CodexRpcOptions) => Promise<CodexRpcClient>;
  /** Interrupt wait timeout before force-closing a hung server (ms). */
  interruptTimeoutMs?: number;
}

export interface CodexEngineSession extends EngineSession {
  /** Steers a message into the active turn via `turn/steer`. Returns null if no steerable turn is active. */
  steer(message: EngineMessage): Promise<EngineAccepted | null>;
  /** Triggers Codex's native thread compaction (`thread/compact/start`) on the open persistent thread. */
  compact(): Promise<boolean>;
  /** Records the latest OptChat memory log length into `codex-thread.json` after a turn is logged. */
  syncLogLength(logLength: number): void;
  /** Current Codex thread id, if a thread is loaded or persisted. */
  threadId(): string | null;
  /** Starts the underlying `codex app-server --stdio` process ahead of the first message. */
  start(): Promise<void>;
}

interface ActiveTurn {
  ourTurnId: string;
  codexTurnId: string;
  messageId: string | null;
  interrupting: boolean;
  textByItem: Map<string, string>;
  finalTextItems: Set<string>;
  reasoningByItem: Map<string, string>;
  finalReasoningItems: Set<string>;
  cmdOutByItem: Map<string, string>;
  toolItems: Map<string, { name: string; input: unknown }>;
  resolveEnded: () => void;
  ended: Promise<void>;
}

interface PendingPermission {
  rpcId: string | number;
  method: "item/commandExecution/requestApproval" | "item/fileChange/requestApproval";
  turn: string | null;
}

function sha256Short(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function threadFilePath(stateDir: string): string {
  return join(stateDir, "codex-thread.json");
}

export function readPersistedThread(stateDir: string): PersistedThread | null {
  try {
    const raw = JSON.parse(readFileSync(threadFilePath(stateDir), "utf8")) as Partial<PersistedThread>;
    if (
      typeof raw?.threadId === "string" &&
      raw.threadId &&
      typeof raw.promptHash === "string" &&
      typeof raw.cwd === "string" &&
      typeof raw.logLength === "number" &&
      Number.isFinite(raw.logLength)
    ) {
      return { threadId: raw.threadId, promptHash: raw.promptHash, cwd: raw.cwd, logLength: raw.logLength };
    }
  } catch {
    // Missing or unreadable file: start fresh.
  }
  return null;
}

export function writePersistedThread(stateDir: string, data: PersistedThread): void {
  const path = threadFilePath(stateDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

function messagePartsToText(message: EngineMessage): string {
  return message.parts
    .map((p) => (p.type === "text" ? p.text : p.type === "file" ? `[file: ${p.path}]` : ""))
    .filter(Boolean)
    .join("\n");
}

/** Extracts `[image: /abs/path ...]` paths so Codex receives both the text and native `localImage` inputs. */
export function buildUserInput(promptText: string): Array<Record<string, unknown>> {
  const inputs: Array<Record<string, unknown>> = [{ type: "text", text: promptText, text_elements: [] }];
  const seen = new Set<string>();
  for (const match of promptText.matchAll(/\[image:\s*(\/[^\]\s]+)(?:\s[^\]]*)?\]/g)) {
    const path = match[1]!;
    if (seen.has(path) || path.includes("..")) continue;
    if (existsSync(path)) {
      seen.add(path);
      inputs.push({ type: "localImage", path });
    }
  }
  return inputs;
}

function classifyCodexErrorInfo(info: unknown, message: string): { refused: boolean; kind: EngineFailureKind } {
  const code = typeof info === "string" ? info : info && typeof info === "object" ? Object.keys(info)[0] ?? "" : "";
  if (code === "misalignmentPolicyViolation" || code === "cyberPolicy" || code === "bioPolicy") {
    return { refused: true, kind: "engine" };
  }
  if (code === "unauthorized") return { refused: false, kind: "auth" };
  if (
    code === "rateLimitExceeded" ||
    code === "usageLimitExceeded" ||
    code === "sessionBudgetExceeded" ||
    code === "apiKeySpendLimitExceeded" ||
    code === "projectSpendLimitExceeded" ||
    code === "organizationSpendLimitExceeded"
  ) {
    return { refused: false, kind: "rate-limit" };
  }
  const c = classify(message);
  if (c === "auth") return { refused: false, kind: "auth" };
  if (c === "quota") return { refused: false, kind: "rate-limit" };
  if (c === "missing") return { refused: false, kind: "unavailable" };
  return { refused: false, kind: "engine" };
}

function errorKindFromThrown(err: unknown): EngineFailureKind {
  const msg = (err as Error)?.message ?? String(err);
  const c = classify(msg);
  if (c === "auth") return "auth";
  if (c === "quota") return "rate-limit";
  if (c === "missing" || /closed|exited|spawn|ENOENT|timed out/i.test(msg)) return "unavailable";
  if (err instanceof RpcError && err.code === -32602) return "protocol";
  return "engine";
}

function mapToolFromItem(item: Record<string, unknown>): { id: string; name: string; input: unknown; output?: string; isError?: boolean } | null {
  const id = typeof item.id === "string" ? item.id : "";
  const type = item.type;
  if (!id || typeof type !== "string") return null;
  switch (type) {
    case "commandExecution": {
      const exitCode = typeof item.exitCode === "number" ? item.exitCode : null;
      const status = item.status;
      return {
        id,
        name: "Bash",
        input: { command: item.command ?? "", ...(item.cwd ? { cwd: item.cwd } : {}) },
        output: typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "",
        isError: status === "failed" || status === "declined" || (exitCode !== null && exitCode !== 0),
      };
    }
    case "fileChange": {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const summary = changes
        .map((c) => {
          const rec = c as { path?: unknown; kind?: unknown };
          const kind = typeof rec.kind === "string" ? rec.kind : rec.kind && typeof rec.kind === "object" ? Object.keys(rec.kind)[0] : "edit";
          return `${kind ?? "edit"} ${String(rec.path ?? "")}`.trim();
        })
        .join("\n");
      return {
        id,
        name: "Edit",
        input: { changes },
        output: summary,
        isError: item.status === "failed" || item.status === "declined",
      };
    }
    case "mcpToolCall": {
      const server = typeof item.server === "string" ? item.server : "mcp";
      const tool = typeof item.tool === "string" ? item.tool : "tool";
      const errObj = item.error as { message?: unknown } | null | undefined;
      let output = "";
      if (errObj && typeof errObj.message === "string") {
        output = errObj.message;
      } else if (item.result && typeof item.result === "object") {
        const res = item.result as { content?: unknown };
        if (Array.isArray(res.content)) {
          output = res.content
            .map((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : ""))
            .filter(Boolean)
            .join("\n");
        } else {
          output = JSON.stringify(item.result);
        }
      }
      return {
        id,
        name: `${server}.${tool}`,
        input: item.arguments ?? {},
        output,
        isError: item.status === "failed" || Boolean(errObj),
      };
    }
    case "webSearch": {
      return {
        id,
        name: "WebSearch",
        input: { query: item.query ?? item.action ?? "" },
        output: typeof item.query === "string" ? item.query : "",
        isError: false,
      };
    }
    case "imageView": {
      return {
        id,
        name: "Read",
        input: { file_path: item.path ?? "" },
        output: typeof item.path === "string" ? item.path : "",
        isError: false,
      };
    }
    case "dynamicToolCall": {
      const tool = typeof item.tool === "string" ? item.tool : "tool";
      const items = Array.isArray(item.contentItems) ? item.contentItems : [];
      const output = items
        .map((c) => (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : ""))
        .filter(Boolean)
        .join("\n");
      return {
        id,
        name: tool,
        input: item.arguments ?? {},
        output,
        isError: item.status === "failed" || item.success === false,
      };
    }
    case "collabAgentToolCall": {
      const tool = typeof item.tool === "string" ? item.tool : "subagent";
      return {
        id,
        name: tool,
        input: { ...(item.prompt ? { prompt: item.prompt } : {}), ...(item.model ? { model: item.model } : {}) },
        output: typeof item.status === "string" ? item.status : "",
        isError: item.status === "failed",
      };
    }
    default:
      return null;
  }
}

function mcpConfigFrom(mcp: { url: string; token: string } | MemoryMcp): Record<string, unknown> {
  if ("token" in mcp) {
    return {
      mcp_servers: {
        optchat: {
          url: mcp.url,
          http_headers: { Authorization: `Bearer ${mcp.token}` },
        },
      },
    };
  }
  const server = mcp.server({ http: true });
  if ("url" in server) {
    const headers: Record<string, string> = {};
    for (const h of server.headers) headers[h.name] = h.value;
    return {
      mcp_servers: {
        [server.name]: {
          url: server.url,
          http_headers: headers,
        },
      },
    };
  }
  const env: Record<string, string> = {};
  for (const e of server.env) env[e.name] = e.value;
  return {
    mcp_servers: {
      [server.name]: {
        command: server.command,
        args: server.args,
        env,
      },
    },
  };
}

export function createCodexSession(options: CodexSessionOptions): CodexEngineSession {
  const listeners = new Set<(e: EngineEvent) => void>();
  const permissions = new Map<string, PendingPermission>();
  const sent = new Map<string, Promise<EngineAccepted>>();
  let rpc: CodexRpcClient | null = null;
  let threadId: string | null = null;
  let activePromptHash = "";
  let syncedLogLength = -1;
  let active: ActiveTurn | null = null;
  let pendingStart: { ourTurnId: string; messageId: string | null; text: string } | null = null;
  let run: { model?: string; effort?: string } = {};
  let closed = false;
  /** Aborted at close: an app-server still starting ends too. */
  const ended = new AbortController();
  let connecting: Promise<CodexRpcClient> | null = null;
  let turnSeq = 0;

  const emit = (e: EngineEvent) => {
    for (const l of [...listeners]) l(e);
  };

  const newTurnId = () => `codex-${Date.now().toString(36)}-${++turnSeq}-${randomBytes(3).toString("hex")}`;

  const approvalPolicy = () => (options.askPermissions ? "on-request" : "never");
  const sandboxMode = () => (options.askPermissions ? "workspace-write" : "danger-full-access");
  const sandboxPolicy = () =>
    options.askPermissions
      ? { type: "workspaceWrite", writableRoots: [options.cwd], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
      : { type: "dangerFullAccess" };

  function beginTurn(codexTurnId: string, meta?: { ourTurnId: string; messageId: string | null; text: string }): ActiveTurn {
    if (active && active.codexTurnId === codexTurnId) return active;
    const ourTurnId = meta?.ourTurnId ?? newTurnId();
    let resolveEnded!: () => void;
    const ended = new Promise<void>((r) => (resolveEnded = r));
    const turn: ActiveTurn = {
      ourTurnId,
      codexTurnId,
      messageId: meta?.messageId ?? null,
      interrupting: false,
      textByItem: new Map(),
      finalTextItems: new Set(),
      reasoningByItem: new Map(),
      finalReasoningItems: new Set(),
      cmdOutByItem: new Map(),
      toolItems: new Map(),
      resolveEnded,
      ended,
    };
    active = turn;
    emit({
      type: "turn.start",
      turn: ourTurnId,
      message: meta?.messageId ?? null,
      ...(meta?.text ? { text: meta.text } : {}),
      ...(meta?.messageId === null ? { origin: "engine" as const } : {}),
    });
    return turn;
  }

  function finishTurn(reason: "done" | "stopped" | "refused" | "error", error?: EngineFailure, detail?: string) {
    const t = active;
    if (!t) return;
    active = null;
    for (const [itemId, text] of t.textByItem.entries()) {
      if (!t.finalTextItems.has(itemId) && text) {
        emit({ type: "text", turn: t.ourTurnId, block: itemId, text, final: true });
      }
    }
    for (const [itemId, text] of t.reasoningByItem.entries()) {
      if (!t.finalReasoningItems.has(itemId) && text) {
        emit({ type: "thinking", turn: t.ourTurnId, block: itemId, text, final: true });
      }
    }
    for (const [pid, p] of [...permissions.entries()]) {
      if (p.turn === t.ourTurnId) {
        permissions.delete(pid);
        emit({ type: "permission.done", id: pid });
      }
    }
    const finalReason = t.interrupting ? "stopped" : reason;
    emit({
      type: "turn.end",
      turn: t.ourTurnId,
      reason: finalReason,
      ...(finalReason === "error" && error ? { error } : {}),
      ...(detail ? { detail } : {}),
    });
    t.resolveEnded();
  }

  function handleNotification(method: string, rawParams: unknown) {
    const params = (rawParams ?? {}) as Record<string, unknown>;
    switch (method) {
      case "turn/started": {
        const turn = params.turn as { id?: unknown; text?: unknown } | undefined;
        const codexTurnId = typeof turn?.id === "string" ? turn.id : "";
        if (!codexTurnId) return;
        if (active && active.codexTurnId === codexTurnId) return;
        const meta = pendingStart;
        pendingStart = null;
        if (meta) {
          beginTurn(codexTurnId, meta);
        } else {
          const text = typeof turn?.text === "string" ? turn.text : "";
          beginTurn(codexTurnId, { ourTurnId: newTurnId(), messageId: null, text });
        }
        return;
      }
      case "item/agentMessage/delta": {
        if (!active) return;
        const itemId = typeof params.itemId === "string" ? params.itemId : "msg";
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (!delta) return;
        const next = (active.textByItem.get(itemId) ?? "") + delta;
        active.textByItem.set(itemId, next);
        emit({ type: "text", turn: active.ourTurnId, block: itemId, text: next, final: false });
        return;
      }
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        if (!active) return;
        const itemId = typeof params.itemId === "string" ? params.itemId : "reason";
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (!delta) return;
        const next = (active.reasoningByItem.get(itemId) ?? "") + delta;
        active.reasoningByItem.set(itemId, next);
        emit({ type: "thinking", turn: active.ourTurnId, block: itemId, text: next, final: false });
        return;
      }
      case "item/commandExecution/outputDelta": {
        if (!active) return;
        const itemId = typeof params.itemId === "string" ? params.itemId : "";
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (!itemId || !delta) return;
        const next = (active.cmdOutByItem.get(itemId) ?? "") + delta;
        active.cmdOutByItem.set(itemId, next);
        const tool = active.toolItems.get(itemId);
        if (tool) {
          emit({ type: "tool", turn: active.ourTurnId, id: itemId, name: tool.name, phase: "running", input: tool.input, output: next });
        }
        return;
      }
      case "item/started": {
        if (!active || !params.item || typeof params.item !== "object") return;
        const item = params.item as Record<string, unknown>;
        const tool = mapToolFromItem(item);
        if (tool) {
          active.toolItems.set(tool.id, { name: tool.name, input: tool.input });
          emit({ type: "tool", turn: active.ourTurnId, id: tool.id, name: tool.name, phase: "running", input: tool.input });
        }
        return;
      }
      case "item/completed": {
        if (!active || !params.item || typeof params.item !== "object") return;
        const item = params.item as Record<string, unknown>;
        const itemId = typeof item.id === "string" ? item.id : "";
        if (item.type === "agentMessage") {
          const text = typeof item.text === "string" ? item.text : (active.textByItem.get(itemId) ?? "");
          active.textByItem.set(itemId, text);
          active.finalTextItems.add(itemId);
          if (text) emit({ type: "text", turn: active.ourTurnId, block: itemId || "msg", text, final: true });
          return;
        }
        if (item.type === "reasoning") {
          const summary = Array.isArray(item.summary) ? item.summary.filter((s): s is string => typeof s === "string").join("\n") : "";
          const content = Array.isArray(item.content) ? item.content.filter((s): s is string => typeof s === "string").join("\n") : "";
          const text = summary || content || (active.reasoningByItem.get(itemId) ?? "");
          active.reasoningByItem.set(itemId, text);
          active.finalReasoningItems.add(itemId);
          if (text) emit({ type: "thinking", turn: active.ourTurnId, block: itemId || "reason", text, final: true });
          return;
        }
        const tool = mapToolFromItem(item);
        if (tool) {
          active.toolItems.delete(tool.id);
          const output = tool.output || active.cmdOutByItem.get(tool.id) || "";
          active.cmdOutByItem.delete(tool.id);
          emit({
            type: "tool",
            turn: active.ourTurnId,
            id: tool.id,
            name: tool.name,
            phase: "done",
            input: tool.input,
            output,
            isError: Boolean(tool.isError),
          });
        }
        return;
      }
      case "thread/tokenUsage/updated": {
        const tu = params.tokenUsage as
          | {
              last?: {
                totalTokens?: number;
                inputTokens?: number;
                cachedInputTokens?: number;
                cacheWriteInputTokens?: number;
                outputTokens?: number;
              };
              total?: {
                totalTokens?: number;
                inputTokens?: number;
                cachedInputTokens?: number;
                cacheWriteInputTokens?: number;
                outputTokens?: number;
              };
              modelContextWindow?: number | null;
            }
          | undefined;
        if (!tu?.last) return;
        const rawIn = typeof tu.last.inputTokens === "number" ? tu.last.inputTokens : 0;
        const cacheRead = typeof tu.last.cachedInputTokens === "number" ? tu.last.cachedInputTokens : 0;
        const cacheWrite = typeof tu.last.cacheWriteInputTokens === "number" ? tu.last.cacheWriteInputTokens : 0;
        const output = typeof tu.last.outputTokens === "number" ? tu.last.outputTokens : 0;
        const usage: EngineUsage = {
          kind: "turn",
          input: Math.max(0, rawIn - cacheRead),
          output,
          cacheRead,
          cacheWrite,
          costUsd: null,
          model: run.model ?? null,
          raw: {
            contextUsed: typeof tu.last.totalTokens === "number" ? tu.last.totalTokens : undefined,
            contextSize: typeof tu.modelContextWindow === "number" ? tu.modelContextWindow : undefined,
            total: tu.total,
            last: tu.last,
          },
        };
        emit({ type: "usage", turn: active?.ourTurnId ?? null, usage });
        return;
      }
      case "account/rateLimits/updated": {
        const snap = params.rateLimits as CodexRateLimitSnapshotWire | undefined;
        const limits = rateLimitsFromSnapshot(snap);
        if (!limits.length) return;
        emit({
          type: "usage",
          turn: active?.ourTurnId ?? null,
          usage: { kind: "turn", rateLimits: limits, raw: snap },
        });
        return;
      }
      case "turn/completed": {
        const turn = params.turn as
          | {
              id?: unknown;
              status?: unknown;
              error?: { message?: unknown; codexErrorInfo?: unknown; additionalDetails?: unknown } | null;
            }
          | undefined;
        if (!active) return;
        const status = turn?.status;
        if (status === "interrupted") {
          finishTurn("stopped");
          return;
        }
        if (status === "failed") {
          const message =
            typeof turn?.error?.message === "string" && turn.error.message.trim()
              ? turn.error.message.trim()
              : typeof turn?.error?.additionalDetails === "string" && turn.error.additionalDetails.trim()
                ? turn.error.additionalDetails.trim()
                : "Codex turn failed";
          const classified = classifyCodexErrorInfo(turn?.error?.codexErrorInfo, message);
          if (classified.refused) {
            finishTurn("refused", undefined, message);
          } else {
            finishTurn("error", { kind: classified.kind, message }, message);
          }
          return;
        }
        finishTurn("done");
        return;
      }
      case "error": {
        const errObj = params.error as { message?: unknown; codexErrorInfo?: unknown } | undefined;
        const willRetry = params.willRetry === true;
        const message = typeof errObj?.message === "string" ? errObj.message : typeof params.message === "string" ? params.message : "";
        if (!message) return;
        if (willRetry) {
          emit({ type: "notice", level: "warning", text: `Codex retrying: ${message}` });
        }
        return;
      }
    }
  }

  function handleServerRequest(id: string | number, method: string, rawParams: unknown) {
    const client = rpc;
    if (!client) return;
    const params = (rawParams ?? {}) as Record<string, unknown>;
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
      if (!options.askPermissions) {
        client.respond(id, { decision: "accept" });
        return;
      }
      const permId = `codex-perm-${String(id)}`;
      const isCmd = method === "item/commandExecution/requestApproval";
      const tool = isCmd ? "Bash" : "Write";
      const title = isCmd
        ? `Run command${typeof params.command === "string" && params.command ? `: ${params.command.slice(0, 80)}` : ""}?`
        : "Apply file changes?";
      const description = typeof params.reason === "string" && params.reason ? params.reason : undefined;
      const input: Record<string, unknown> = isCmd
        ? { command: params.command ?? "", ...(params.cwd ? { cwd: params.cwd } : {}) }
        : {
            ...(params.grantRoot ? { file_path: params.grantRoot } : {}),
            ...(params.reason ? { reason: params.reason } : {}),
          };
      permissions.set(permId, { rpcId: id, method, turn: active?.ourTurnId ?? null });
      emit({
        type: "permission",
        turn: active?.ourTurnId ?? null,
        id: permId,
        tool,
        input,
        title,
        ...(description ? { description } : {}),
      });
      return;
    }
    client.respondError(id, -32601, `unsupported server request: ${method}`);
  }

  async function ensureConnected(): Promise<CodexRpcClient> {
    if (rpc && !rpc.closed) return rpc;
    const factory = options.connect ?? connectCodexRpc;
    if (closed) throw new EngineError("unavailable", "the engine session is closed");
    const connect = factory({ cwd: options.cwd, env: options.env, signal: ended.signal });
    connecting = connect;
    const client = await connect.finally(() => {
      if (connecting === connect) connecting = null;
    });
    if (closed) {
      await client.close();
      throw new EngineError("unavailable", "the engine session is closed");
    }
    rpc = client;
    client.onNotification(handleNotification);
    client.onServerRequest(handleServerRequest);
    client.onExit((reason) => {
      if (rpc === client) {
        rpc = null;
        threadId = null;
      }
      for (const pid of [...permissions.keys()]) {
        permissions.delete(pid);
        emit({ type: "permission.done", id: pid });
      }
      if (active) {
        const c = classify(reason);
        const kind: EngineFailureKind = c === "auth" ? "auth" : c === "quota" ? "rate-limit" : "unavailable";
        finishTurn("error", { kind, message: reason }, reason);
      }
    });
    return client;
  }

  async function ensureThread(ctx: TurnContextSource, logLength: number): Promise<{ client: CodexRpcClient; tid: string; needsContext: boolean }> {
    const client = await ensureConnected();
    const promptHash = sha256Short(ctx.instructions);
    if (threadId && activePromptHash === promptHash) {
      const needsContext = syncedLogLength !== logLength;
      return { client, tid: threadId, needsContext };
    }

    const mcp = await options.mcpServer();
    const config = mcpConfigFrom(mcp);
    const saved = readPersistedThread(options.stateDir);
    const canResume = saved !== null && saved.promptHash === promptHash && saved.cwd === options.cwd;

    if (canResume) {
      try {
        const res = await client.request<{ thread: { id: string } }>(
          "thread/resume",
          {
            threadId: saved.threadId,
            cwd: options.cwd,
            ...(run.model ? { model: run.model } : {}),
            approvalPolicy: approvalPolicy(),
            sandbox: sandboxMode(),
            developerInstructions: ctx.instructions || null,
            config,
            excludeTurns: true,
          },
          30_000,
        );
        threadId = res.thread.id;
        activePromptHash = promptHash;
        syncedLogLength = saved.logLength;
        const needsContext = saved.logLength !== logLength;
        return { client, tid: threadId, needsContext };
      } catch {
        // Saved thread rollout was pruned, never materialized, or rejected: start a fresh persistent thread.
      }
    }

    const res = await client.request<{ thread: { id: string } }>(
      "thread/start",
      {
        cwd: options.cwd,
        ...(run.model ? { model: run.model } : {}),
        approvalPolicy: approvalPolicy(),
        sandbox: sandboxMode(),
        ephemeral: false,
        developerInstructions: ctx.instructions || null,
        config,
      },
      30_000,
    );
    threadId = res.thread.id;
    activePromptHash = promptHash;
    syncedLogLength = logLength;
    writePersistedThread(options.stateDir, {
      threadId,
      promptHash,
      cwd: options.cwd,
      logLength,
    });
    return { client, tid: threadId, needsContext: true };
  }

  const session: CodexEngineSession = {
    caps: CODEX_CAPS,

    async send(message: EngineMessage): Promise<EngineAccepted> {
      const again = sent.get(message.id);
      if (again) return again;
      if (closed) throw new EngineError("unavailable", "the engine session is closed");
      if (message.parts.some((p) => p.type === "image")) {
        throw new EngineError("protocol", "Codex bots take images as files (caps.images: path)");
      }
      if (options.known?.(message.id)) {
        const before = Promise.resolve<EngineAccepted>({ accepted: "before", turn: null });
        sent.set(message.id, before);
        return before;
      }

      const promise = (async (): Promise<EngineAccepted> => {
        const rawText = messagePartsToText(message);
        const { context, logLength } = await options.context();
        let client: CodexRpcClient;
        let tid: string;
        let needsContext: boolean;
        try {
          ({ client, tid, needsContext } = await ensureThread(context, logLength));
        } catch (err) {
          throw new EngineError(errorKindFromThrown(err), (err as Error).message);
        }

        const prefix = needsContext ? contextText(context) : "";
        const fullPrompt = prefix ? `${prefix}\n\n${rawText}` : rawText;
        const ourTurnId = newTurnId();
        pendingStart = { ourTurnId, messageId: message.id, text: rawText };

        try {
          const res = await client.request<{ turn: { id: string } }>(
            "turn/start",
            {
              threadId: tid,
              clientUserMessageId: message.id,
              input: buildUserInput(fullPrompt),
              cwd: options.cwd,
              approvalPolicy: approvalPolicy(),
              sandboxPolicy: sandboxPolicy(),
              ...(run.model ? { model: run.model } : {}),
              ...(run.effort ? { effort: run.effort } : {}),
            },
            30_000,
          );
          const codexTurnId = res?.turn?.id ?? `codex-t-${ourTurnId}`;
          const meta = pendingStart;
          pendingStart = null;
          const t = beginTurn(codexTurnId, meta ?? { ourTurnId, messageId: message.id, text: rawText });
          return { accepted: "turn", turn: t.ourTurnId };
        } catch (err) {
          pendingStart = null;
          const baseKind = errorKindFromThrown(err);
          const msg = (err as Error).message ?? String(err);
          if (active && active.ourTurnId === ourTurnId) {
            finishTurn("error", { kind: baseKind, message: msg }, msg);
            throw new EngineError(baseKind, msg);
          }
          // Never taken by the engine before a turn started: report as undelivered unless auth/quota/unavailable/protocol.
          const kind = baseKind === "engine" ? "undelivered" : baseKind;
          throw new EngineError(kind, msg);
        }
      })();

      sent.set(message.id, promise);
      promise.catch(() => {
        // Allow retry only if not delivered; keep promise rejected for caller.
      });
      return promise;
    },

    async steer(message: EngineMessage): Promise<EngineAccepted | null> {
      if (closed || !active || active.interrupting || !rpc || rpc.closed || !threadId) return null;
      if (message.parts.some((p) => p.type === "image")) {
        throw new EngineError("protocol", "Codex bots take images as files (caps.images: path)");
      }
      const targetTurn = active;
      const rawText = messagePartsToText(message);
      try {
        await rpc.request<{ turnId: string }>(
          "turn/steer",
          {
            threadId,
            expectedTurnId: targetTurn.codexTurnId,
            clientUserMessageId: message.id,
            input: buildUserInput(rawText),
          },
          15_000,
        );
      } catch {
        // Active turn ended or is non-steerable (e.g. activeTurnNotSteerable): caller queues for next turn.
        return null;
      }
      if (!active || active.ourTurnId !== targetTurn.ourTurnId) return null;
      emit({ type: "turn.input", turn: targetTurn.ourTurnId, message: message.id, text: rawText });
      const accepted: EngineAccepted = { accepted: "into-turn", turn: targetTurn.ourTurnId };
      sent.set(message.id, Promise.resolve(accepted));
      return accepted;
    },

    async interrupt(): Promise<void> {
      const t = active;
      if (!t) return;
      t.interrupting = true;
      const client = rpc;
      if (client && !client.closed && threadId) {
        await client.request("turn/interrupt", { threadId, turnId: t.codexTurnId }, 10_000).catch(() => {});
      }
      const timeoutMs = options.interruptTimeoutMs ?? 10_000;
      await Promise.race([
        t.ended,
        new Promise<void>((resolve) =>
          setTimeout(() => {
            if (active === t) {
              finishTurn("stopped");
              void rpc?.close();
              rpc = null;
              threadId = null;
            }
            resolve();
          }, timeoutMs),
        ),
      ]);
    },

    async permission(id: string, answer: { allow: boolean; message?: string; input?: Record<string, unknown> }): Promise<void> {
      const pending = permissions.get(id);
      if (!pending) throw new EngineError("protocol", `unknown permission request: ${id}`);
      permissions.delete(id);
      rpc?.respond(pending.rpcId, { decision: answer.allow ? "accept" : "decline" });
      emit({ type: "permission.done", id });
    },

    async configure(next: { model?: string; effort?: string }): Promise<void> {
      run = { ...next };
    },

    complete: options.complete,

    async compact(): Promise<boolean> {
      if (closed || active || !rpc || rpc.closed || !threadId) return false;
      await rpc.request("thread/compact/start", { threadId }, 30_000);
      return true;
    },

    syncLogLength(logLength: number): void {
      syncedLogLength = logLength;
      if (threadId) {
        writePersistedThread(options.stateDir, {
          threadId,
          promptHash: activePromptHash,
          cwd: options.cwd,
          logLength,
        });
      }
    },

    threadId(): string | null {
      return threadId ?? readPersistedThread(options.stateDir)?.threadId ?? null;
    },

    async start(): Promise<void> {
      await ensureConnected();
    },

    async park(): Promise<boolean> {
      if (closed || active || permissions.size > 0) return false;
      const client = rpc;
      rpc = null;
      threadId = null;
      if (client && !client.closed) await client.close();
      return true;
    },

    on(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      for (const pid of [...permissions.keys()]) {
        permissions.delete(pid);
        emit({ type: "permission.done", id: pid });
      }
      if (active) {
        finishTurn("error", { kind: "unavailable", message: "the engine session closed" }, "the engine session closed");
      }
      const client = rpc;
      rpc = null;
      threadId = null;
      const started = connecting;
      ended.abort();
      await Promise.all([client?.close(), started?.then((c) => c.close(), () => {})]);
    },
  };

  return session;
}
