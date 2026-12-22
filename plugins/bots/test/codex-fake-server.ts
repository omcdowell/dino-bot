/**
 * In-memory fake `codex app-server --stdio` over PassThrough streams for unit, contract, and turn-context tests.
 * Speaks the real JSON-RPC 2.0 v2 protocol (initialize, thread/start, thread/resume, turn/start, turn/steer,
 * turn/interrupt, thread/compact/start, model/list, account/rateLimits/read, notifications, and approval requests).
 */
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import type { CodexRpcOptions, RpcTransport } from "../server/codex/rpc";
import { connectCodexRpc } from "../server/codex/rpc";

export interface FakeTurnCall {
  threadId: string;
  turnId: string;
  params: Record<string, unknown>;
  text: string;
  model?: string;
  effort?: string;
}

export interface FakeSteerCall {
  threadId: string;
  expectedTurnId: string;
  params: Record<string, unknown>;
  text: string;
}

export class FakeCodexServer {
  readonly startedThreads: Array<Record<string, unknown>> = [];
  readonly resumedThreads: Array<Record<string, unknown>> = [];
  readonly turns: FakeTurnCall[] = [];
  readonly steers: FakeSteerCall[] = [];
  readonly interrupts: Array<{ threadId: string; turnId: string }> = [];
  readonly compacts: string[] = [];
  readonly persistedIds = new Set<string>();
  readonly received: string[] = [];
  failResume = false;
  failSteer = false;
  deaf = false;
  models: Array<Record<string, unknown>> = [
    {
      id: "gpt-6.3-astra",
      model: "gpt-6.3-astra",
      displayName: "GPT-6.3-Astra",
      description: "Flagship Codex model",
      hidden: false,
      isDefault: true,
      defaultReasoningEffort: "medium",
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Fast" },
        { reasoningEffort: "medium", description: "Balanced" },
        { reasoningEffort: "high", description: "Deep" },
        { reasoningEffort: "xhigh", description: "Extra deep" },
        { reasoningEffort: "max", description: "Maximum" },
        { reasoningEffort: "ultra", description: "Ultra" },
        { reasoningEffort: "persistent", description: "Autonomous persistent reasoning" },
      ],
    },
    {
      id: "gpt-6-luna",
      model: "gpt-6-luna",
      displayName: "GPT-6-Luna",
      description: "Fast lightweight model",
      hidden: false,
      isDefault: false,
      defaultReasoningEffort: "low",
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Fast" },
        { reasoningEffort: "medium", description: "Balanced" },
      ],
    },
  ];
  rateLimits: Record<string, unknown> = {
    rateLimits: {
      limitId: "codex",
      limitName: "Codex",
      planType: "pro",
      primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 7200 },
      secondary: { usedPercent: 42, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 86400 * 3 },
    },
  };

  private threadSeq = 0;
  private turnSeq = 0;
  private itemSeq = 0;
  private reqSeq = 1000;
  private currentOut: PassThrough | null = null;
  private currentIn: PassThrough | null = null;
  private activeThreadId: string | null = null;
  private activeTurnId: string | null = null;
  private exitCbs: Array<(code: number | null, signal: NodeJS.Signals | null, err?: Error) => void> = [];
  private pendingApprovals = new Map<string, (result: Record<string, unknown>) => void>();

  /** Creates a transport factory suitable for `connectCodexRpc({ transport })`. */
  connect = (opts: CodexRpcOptions = {}) => connectCodexRpc({ ...opts, transport: () => this.makeTransport() });

  makeTransport(): RpcTransport {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const stderr = new PassThrough();
    this.currentIn = clientToServer;
    this.currentOut = serverToClient;
    this.exitCbs = [];
    let closed = false;

    const send = (obj: Record<string, unknown>) => {
      if (!closed) serverToClient.write(`${JSON.stringify(obj)}\n`);
    };

    const rl = createInterface({ input: clientToServer });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: { id?: string | number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown> };
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (msg.id !== undefined && msg.method === undefined && msg.result !== undefined) {
        const cb = this.pendingApprovals.get(String(msg.id));
        if (cb) {
          this.pendingApprovals.delete(String(msg.id));
          cb(msg.result);
        }
        return;
      }
      if (!msg.method) return;
      const p = msg.params ?? {};
      switch (msg.method) {
        case "initialize":
          send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake-codex/0.177.3", codexHome: "/tmp/codex" } });
          return;
        case "initialized":
          return;
        case "model/list":
          send({ jsonrpc: "2.0", id: msg.id, result: { data: this.models, nextCursor: null } });
          return;
        case "account/rateLimits/read":
          send({ jsonrpc: "2.0", id: msg.id, result: this.rateLimits });
          return;
        case "thread/start": {
          const tid = `thr-${++this.threadSeq}`;
          this.activeThreadId = tid;
          this.persistedIds.add(tid);
          this.startedThreads.push(p);
          send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: tid, cwd: p.cwd ?? "/", ephemeral: p.ephemeral === true } } });
          return;
        }
        case "thread/resume": {
          const tid = String(p.threadId ?? "");
          this.resumedThreads.push(p);
          if (this.failResume || !this.persistedIds.has(tid)) {
            send({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: `no rollout found for thread id ${tid}` } });
            return;
          }
          this.activeThreadId = tid;
          send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: tid, cwd: p.cwd ?? "/", ephemeral: false } } });
          return;
        }
        case "turn/start": {
          if (this.deaf) {
            send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "agent refused message" } });
            return;
          }
          const tid = String(p.threadId ?? this.activeThreadId ?? "");
          const turnId = `cturn-${++this.turnSeq}`;
          this.activeThreadId = tid;
          this.activeTurnId = turnId;
          const inputs = Array.isArray(p.input) ? (p.input as Array<{ type?: string; text?: string }>) : [];
          const text = inputs
            .filter((i) => i.type === "text" && typeof i.text === "string")
            .map((i) => i.text!)
            .join("\n");
          const plain = text.includes("</previous_exchange>")
            ? text.slice(text.indexOf("</previous_exchange>") + "</previous_exchange>".length).trim()
            : text.includes("</chat>")
              ? text.slice(text.indexOf("</chat>") + "</chat>".length).trim()
              : text;
          this.received.push(plain);
          this.turns.push({
            threadId: tid,
            turnId,
            params: p,
            text,
            ...(typeof p.model === "string" ? { model: p.model } : {}),
            ...(typeof p.effort === "string" ? { effort: p.effort } : {}),
          });
          send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
          send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId, status: "inProgress", items: [] } } });
          return;
        }
        case "turn/steer": {
          const tid = String(p.threadId ?? "");
          const expectedTurnId = String(p.expectedTurnId ?? "");
          if (this.deaf || this.failSteer || !this.activeTurnId || this.activeTurnId !== expectedTurnId) {
            send({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "activeTurnNotSteerable" } });
            return;
          }
          const inputs = Array.isArray(p.input) ? (p.input as Array<{ type?: string; text?: string }>) : [];
          const text = inputs
            .filter((i) => i.type === "text" && typeof i.text === "string")
            .map((i) => i.text!)
            .join("\n");
          this.received.push(text);
          this.steers.push({ threadId: tid, expectedTurnId, params: p, text });
          send({ jsonrpc: "2.0", id: msg.id, result: { turnId: expectedTurnId } });
          return;
        }
        case "turn/interrupt": {
          const tid = String(p.threadId ?? "");
          const turnId = String(p.turnId ?? "");
          this.interrupts.push({ threadId: tid, turnId });
          send({ jsonrpc: "2.0", id: msg.id, result: {} });
          if (this.activeTurnId === turnId) {
            this.activeTurnId = null;
            send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "interrupted", items: [], error: null } } });
          }
          return;
        }
        case "thread/compact/start": {
          this.compacts.push(String(p.threadId ?? ""));
          send({ jsonrpc: "2.0", id: msg.id, result: {} });
          return;
        }
        default:
          send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } });
      }
    });

    return {
      stdin: clientToServer,
      stdout: serverToClient,
      stderr,
      onExit: (cb) => {
        this.exitCbs.push(cb);
      },
      close: async () => {
        if (closed) return;
        closed = true;
        rl.close();
        clientToServer.end();
        serverToClient.end();
        stderr.end();
        for (const cb of [...this.exitCbs]) cb(0, null);
      },
    };
  }

  notify(method: string, params: Record<string, unknown>) {
    this.currentOut?.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  /** Part of a message the turn is still writing. */
  write(delta: string) {
    this.notify("item/agentMessage/delta", { threadId: this.activeThreadId, turnId: this.activeTurnId, itemId: "msg-open", delta });
  }
  async say(chunks: string[]) {
    const itemId = `msg-${++this.itemSeq}`;
    let full = "";
    for (const chunk of chunks) {
      const delta = chunk.startsWith(full) ? chunk.slice(full.length) : chunk;
      full = chunk.startsWith(full) ? chunk : full + chunk;
      this.notify("item/agentMessage/delta", { threadId: this.activeThreadId, turnId: this.activeTurnId, itemId, delta });
    }
    this.notify("item/completed", {
      threadId: this.activeThreadId,
      turnId: this.activeTurnId,
      completedAtMs: Date.now(),
      item: { type: "agentMessage", id: itemId, text: full },
    });
  }

  async think(chunks: string[]) {
    const itemId = `rsn-${++this.itemSeq}`;
    let full = "";
    for (const chunk of chunks) {
      const delta = chunk.startsWith(full) ? chunk.slice(full.length) : chunk;
      full = chunk.startsWith(full) ? chunk : full + chunk;
      this.notify("item/reasoning/summaryTextDelta", { threadId: this.activeThreadId, turnId: this.activeTurnId, itemId, delta, summaryIndex: 0 });
    }
    this.notify("item/completed", {
      threadId: this.activeThreadId,
      turnId: this.activeTurnId,
      completedAtMs: Date.now(),
      item: { type: "reasoning", id: itemId, summary: [full], content: [] },
    });
  }

  async tool(id: string, name: string, result: { output: string; isError?: boolean; command?: string }) {
    const isCmd = name === "Bash" || Boolean(result.command);
    const isMcp = name.includes(".");
    const [mcpServer, mcpTool] = isMcp ? name.split(".", 2) : ["optchat", name];
    const startItem = isCmd
      ? { type: "commandExecution", id, command: result.command ?? name, cwd: "/", status: "inProgress", commandActions: [], aggregatedOutput: null, exitCode: null }
      : isMcp
        ? { type: "mcpToolCall", id, server: mcpServer, tool: mcpTool, status: "inProgress", arguments: {}, result: null, error: null }
        : { type: "dynamicToolCall", id, namespace: null, tool: name, arguments: {}, status: "inProgress", contentItems: null, success: null };
    this.notify("item/started", { threadId: this.activeThreadId, turnId: this.activeTurnId, startedAtMs: Date.now(), item: startItem });
    const doneItem = isCmd
      ? {
          type: "commandExecution",
          id,
          command: result.command ?? name,
          cwd: "/",
          status: result.isError ? "failed" : "completed",
          commandActions: [],
          aggregatedOutput: result.output,
          exitCode: result.isError ? 1 : 0,
        }
      : isMcp
        ? {
            type: "mcpToolCall",
            id,
            server: mcpServer,
            tool: mcpTool,
            status: result.isError ? "failed" : "completed",
            arguments: {},
            result: result.isError ? null : { content: [{ type: "text", text: result.output }] },
            error: result.isError ? { message: result.output } : null,
          }
        : {
            type: "dynamicToolCall",
            id,
            namespace: null,
            tool: name,
            arguments: {},
            status: result.isError ? "failed" : "completed",
            contentItems: [{ type: "inputText", text: result.output }],
            success: !result.isError,
          };
    this.notify("item/completed", { threadId: this.activeThreadId, turnId: this.activeTurnId, completedAtMs: Date.now(), item: doneItem });
  }

  async askFileChange(grantRoot: string): Promise<{ allow: boolean }> {
    const id = ++this.reqSeq;
    const itemId = `fc-${++this.itemSeq}`;
    return new Promise((resolve) => {
      this.pendingApprovals.set(String(id), (res) => {
        resolve({ allow: res.decision === "accept" || res.decision === "acceptForSession" });
      });
      this.currentOut?.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "item/fileChange/requestApproval",
          params: { threadId: this.activeThreadId, turnId: this.activeTurnId, itemId, startedAtMs: Date.now(), grantRoot },
        })}\n`,
      );
    });
  }

  async askCommand(command: string, cwd = "/tmp"): Promise<{ allow: boolean }> {
    const id = ++this.reqSeq;
    const itemId = `cmd-${++this.itemSeq}`;
    return new Promise((resolve) => {
      this.pendingApprovals.set(String(id), (res) => {
        resolve({ allow: res.decision === "accept" || res.decision === "acceptForSession" });
      });
      this.currentOut?.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "item/commandExecution/requestApproval",
          params: { kind: "command", threadId: this.activeThreadId, turnId: this.activeTurnId, itemId, startedAtMs: Date.now(), environmentId: null, command, cwd },
        })}\n`,
      );
    });
  }

  emitUsage(inputTokens: number, cachedInputTokens: number, outputTokens: number, contextWindow = 200_000) {
    this.notify("thread/tokenUsage/updated", {
      threadId: this.activeThreadId,
      turnId: this.activeTurnId,
      tokenUsage: {
        last: {
          totalTokens: inputTokens + outputTokens,
          inputTokens,
          cachedInputTokens,
          cacheWriteInputTokens: 0,
          outputTokens,
          reasoningOutputTokens: 0,
        },
        total: {
          totalTokens: inputTokens + outputTokens,
          inputTokens,
          cachedInputTokens,
          cacheWriteInputTokens: 0,
          outputTokens,
          reasoningOutputTokens: 0,
        },
        modelContextWindow: contextWindow,
      },
    });
  }

  emitRateLimits(usedPrimary = 22, usedSecondary = 50) {
    this.notify("account/rateLimits/updated", {
      rateLimits: {
        limitId: "codex",
        limitName: "Codex",
        planType: "pro",
        primary: { usedPercent: usedPrimary, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 },
        secondary: { usedPercent: usedSecondary, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 86400 * 4 },
      },
    });
  }

  async notice(text: string) {
    const turnId = `cturn-${++this.turnSeq}`;
    const tid = this.activeThreadId ?? "thr-notice";
    this.activeThreadId = tid;
    this.activeTurnId = turnId;
    this.notify("turn/started", { threadId: tid, turn: { id: turnId, status: "inProgress", items: [], text } });
  }

  async finish(opts?: { status?: "completed" | "interrupted" | "failed"; error?: { message: string; codexErrorInfo?: string } }) {
    const turnId = this.activeTurnId;
    const tid = this.activeThreadId;
    this.activeTurnId = null;
    this.notify("turn/completed", {
      threadId: tid,
      turn: {
        id: turnId,
        status: opts?.status ?? "completed",
        items: [],
        error: opts?.error ?? null,
      },
    });
  }

  crash(code = 1) {
    const out = this.currentOut;
    const inp = this.currentIn;
    this.currentOut = null;
    this.currentIn = null;
    out?.end();
    inp?.end();
    for (const cb of [...this.exitCbs]) cb(code, null);
  }
}
