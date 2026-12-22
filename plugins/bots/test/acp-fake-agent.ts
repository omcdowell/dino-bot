/**
 * A scripted ACP agent for the ACP engine's tests (server/engine/acp/session.ts). The agent is a real child process
 * (fixtures/acp-relay.mjs) that relays its stdio to a loopback port; this module answers on that port, so a test
 * plays the agent in TypeScript: it answers initialize, session/new, set_config_option and close by itself, holds each
 * prompt until the test finishes it, and says what the test tells it to.
 */
import { randomBytes } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { acpSession, type AcpEngineSession, type AcpOptions } from "../server/engine/acp/session";
import { ANTIGRAVITY_RULES } from "../server/engine/acp/antigravity";
import type { EngineAccepted, EngineMessage, EngineSession } from "../server/engine/contract";

export const RELAY = join(import.meta.dirname, "fixtures", "acp-relay.mjs");

export async function until(ok: () => boolean, what: string, ms = 5000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 2));
  }
}

export interface FakeModel {
  id: string;
  name: string;
  efforts: string[];
}

export interface FakeAgentOptions {
  /** agentCapabilities._meta (agy advertises {antigravity:{systemPrompt:{append:true}}}). */
  meta?: unknown;
  http?: boolean;
  image?: boolean;
  close?: boolean;
  /** sessionCapabilities.additionalDirectories (agy offers it). */
  dirs?: boolean;
  models?: FakeModel[];
  /** The agent never answers a cancelled prompt (a wedged turn). */
  ignoreCancel?: boolean;
  /** initialize fails with this error. */
  initError?: { code: number; message: string };
  /** promptCapabilities.embeddedContext (agy 1.5 offers it): `resource` blocks in a prompt. */
  embeddedContext?: boolean;
  /**
   * As agy 1.5.32 (hydrate_slash_commands): every whitespace-delimited `/<name>` in any TEXT block of a prompt that
   * names one of these commands is appended to the request the model gets (seen: `…</chat>\n\nhi/compact`). Resource
   * blocks are not scanned; agy renders them as `Content of <uri>:\n<text>`.
   */
  slashCommands?: string[];
  /** As agy: each prompt's usage on its own answer, the one a steer supersedes too (Bitzer's audit, 18 Dec). */
  supersededUsage?: Record<string, number>;
}

/** The request agy's model gets for a prompt's blocks (FakeAgent.requests), per FakeAgentOptions.slashCommands. */
export function agyRequest(blocks: Array<Record<string, unknown>>, commands: readonly string[] = []): string {
  let body = "";
  const hits: string[] = [];
  for (const b of blocks) {
    if (b.type === "text" && typeof b.text === "string") {
      body += b.text;
      for (const m of b.text.matchAll(/(?:^|\s)\/([A-Za-z0-9_-]+)(?=\s|$)/g)) if (commands.includes(m[1]!)) hits.push(`/${m[1]}`);
    } else if (b.type === "resource") {
      const r = (b.resource ?? {}) as { uri?: string; text?: string };
      body += `Content of ${r.uri}:\n${r.text ?? ""}`;
    }
  }
  return body + hits.join("");
}

export const FAKE_MODELS: FakeModel[] = [
  { id: "gemini-pro", name: "Gemini Pro", efforts: ["low", "high"] },
  { id: "gemini-flash", name: "Gemini Flash", efforts: ["minimal", "low"] },
  { id: "orchestrator", name: "Orchestrator", efforts: [] },
];

type Sess = { id: string; model: string; effort: string | null; params: Record<string, unknown> };

export class FakeConn {
  pid = 0;
  /** The PASEO_AGENT_ID this agent process was started with (what its tools, e.g. bot-dm, see). */
  agentId: string | null = null;
  private next = 1;
  private readonly waiting = new Map<number, (v: { result?: unknown; error?: unknown }) => void>();
  readonly sessions = new Map<string, Sess>();
  exited = false;
  constructor(
    readonly agent: FakeAgent,
    readonly socket: Socket,
  ) {}
  write(msg: unknown) {
    if (!this.socket.destroyed) this.socket.write(`${JSON.stringify(msg)}\n`);
  }
  update(sessionId: string, update: Record<string, unknown>) {
    this.write({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
  }
  request(method: string, params: unknown): Promise<{ result?: unknown; error?: unknown }> {
    const id = this.next++;
    return new Promise((r) => {
      this.waiting.set(id, r);
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }
  /** An order to the relay process ({"$":"exit"}, {"$":"ignore-term"}). */
  order(o: Record<string, unknown>) {
    this.write({ $: o.$, ...o });
  }
  configOptions(s: Sess) {
    const models = this.agent.options.models ?? FAKE_MODELS;
    const m = models.find((x) => x.id === s.model)!;
    return [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: s.model, options: models.map((x) => ({ value: x.id, name: x.name })) },
      ...(m.efforts.length ? [{ id: "thinking", name: "Thinking", category: "thought_level", type: "select", currentValue: s.effort ?? m.efforts[0], options: m.efforts.map((e) => ({ value: e, name: e })) }] : []),
    ];
  }
  receive(line: string) {
    let msg: { $?: string; pid?: number; key?: string; agentId?: string | null; id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };
    try {
      msg = JSON.parse(line);
    } catch {
      msg = {};
    }
    if (!this.agent.conns.includes(this)) {
      // An agent from its hello with this fake's key. Anything else (another program, or another test's relay,
      // found the reused loopback port) is no agent: it never joins `conns`, so `latest()` stays the real one.
      if (msg.$ !== "hello" || msg.key !== this.agent.key) {
        this.socket.destroy();
        return;
      }
      this.agent.conns.push(this);
    }
    if (msg.$ === "hello") {
      this.pid = msg.pid ?? 0;
      this.agentId = msg.agentId ?? null;
      return;
    }
    if (msg.$) {
      this.agent.marks.push(msg.$);
      return;
    }
    this.agent.log.push(msg.method ?? (msg.error ? "error" : "result"));
    if (msg.method === undefined) {
      const r = this.waiting.get(msg.id!);
      this.waiting.delete(msg.id!);
      r?.({ result: msg.result, error: msg.error });
      return;
    }
    const ok = (result: unknown) => this.write({ jsonrpc: "2.0", id: msg.id, result });
    const fail = (code: number, message: string) => this.write({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
    const o = this.agent.options;
    const p = msg.params ?? {};
    switch (msg.method) {
      case "initialize":
        if (o.initError) return fail(o.initError.code, o.initError.message);
        return ok({
          protocolVersion: 1,
          agentCapabilities: {
            ...(o.meta !== undefined ? { _meta: o.meta } : {}),
            mcpCapabilities: { http: !!o.http },
            promptCapabilities: { image: !!o.image, ...(o.embeddedContext ? { embeddedContext: true } : {}) },
            ...(o.close || o.dirs ? { sessionCapabilities: { ...(o.close ? { close: {} } : {}), ...(o.dirs ? { additionalDirectories: {} } : {}) } } : {}),
          },
        });
      case "session/new": {
        this.agent.newSessions.push(p);
        if (this.agent.deaf) return fail(-32603, "the agent cannot open a session");
        const s: Sess = { id: `s${++this.agent.sessionCount}`, model: (o.models ?? FAKE_MODELS)[0]!.id, effort: null, params: p };
        this.sessions.set(s.id, s);
        return ok({ sessionId: s.id, configOptions: this.configOptions(s) });
      }
      case "session/set_config_option": {
        const s = this.sessions.get(String(p.sessionId));
        if (!s) return fail(-32602, "no session");
        this.agent.configSets.push([String(p.configId), String(p.value)]);
        if (p.configId === "model") {
          s.model = String(p.value);
          s.effort = null;
        } else s.effort = String(p.value);
        return ok({ configOptions: this.configOptions(s) });
      }
      case "session/prompt": {
        const blocks = (p.prompt ?? []) as Array<{ type: string; text?: string }>;
        this.agent.prompts.push({ sessionId: String(p.sessionId), blocks });
        const texts = blocks.filter((b) => b.type === "text");
        this.agent.received.push(texts.at(-1)?.text ?? "");
        this.agent.requests.push(agyRequest(blocks, o.slashCommands));
        // As agy: a prompt to a session whose prompt runs steers that turn. The earlier prompt is answered at once
        // (end_turn) and the turn goes on under this one.
        const was = this.agent.current;
        if (was && was.conn === this && was.sessionId === p.sessionId && was.promptId !== null) {
          this.agent.superseded.push(was.promptId);
          this.write({ jsonrpc: "2.0", id: was.promptId, result: { stopReason: "end_turn", ...(o.supersededUsage ? { usage: o.supersededUsage } : {}) } });
        }
        this.agent.current = { conn: this, sessionId: String(p.sessionId), promptId: msg.id! };
        return;
      }
      case "session/cancel": {
        this.agent.cancels.push(String(p.sessionId));
        const c = this.agent.current;
        if (!o.ignoreCancel && c && c.conn === this && c.sessionId === p.sessionId && c.promptId !== null) {
          this.write({ jsonrpc: "2.0", id: c.promptId, result: { stopReason: "cancelled" } });
          c.promptId = null;
        }
        return;
      }
      case "session/close":
        this.agent.closedSessions.push(String(p.sessionId));
        return ok({});
      default:
        if (msg.id !== undefined) fail(-32601, `no ${msg.method}`);
    }
  }
}

export class FakeAgent {
  readonly conns: FakeConn[] = [];
  readonly received: string[] = [];
  /** Each prompt as agy's model gets it (agyRequest): the blocks joined, with the slash commands agy found appended. */
  readonly requests: string[] = [];
  readonly prompts: Array<{ sessionId: string; blocks: Array<{ type: string; text?: string }> }> = [];
  readonly newSessions: Array<Record<string, unknown>> = [];
  readonly configSets: Array<[string, string]> = [];
  readonly cancels: string[] = [];
  readonly closedSessions: string[] = [];
  readonly log: string[] = [];
  readonly marks: string[] = [];
  /** The prompts a later prompt to the same session steered (answered end_turn at once). */
  readonly superseded: number[] = [];
  sessionCount = 0;
  deaf = false;
  current: { conn: FakeConn; sessionId: string; promptId: number | null } | null = null;
  private server!: Server;
  port = 0;
  /** Sent back by this fake's relays in their hello (sessionOptions): only they count as agents. */
  readonly key = randomBytes(12).toString("hex");
  private bg = 0;

  constructor(readonly options: FakeAgentOptions = {}) {}

  async listen() {
    this.server = createServer((socket) => {
      // Counted as an agent from its first line (FakeConn.receive).
      const conn = new FakeConn(this, socket);
      socket.on("error", () => {});
      socket.on("close", () => (conn.exited = true));
      createInterface({ input: socket }).on("line", (l) => conn.receive(l));
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.port = (this.server.address() as { port: number }).port;
    return this;
  }

  close() {
    for (const c of this.conns) c.socket.destroy();
    return new Promise<void>((r) => this.server.close(() => r()));
  }

  /** The session options that run this agent. */
  sessionOptions(): Pick<AcpOptions, "command" | "args" | "cwd"> {
    return { command: process.execPath, args: [RELAY, String(this.port), this.key], cwd: import.meta.dirname };
  }

  private cur() {
    if (!this.current) throw new Error("the fake agent has no running turn");
    return this.current;
  }
  latest() {
    return this.conns.at(-1)!;
  }

  async say(parts: string[]) {
    const c = this.cur();
    let prev = "";
    for (const p of parts) {
      c.conn.update(c.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: p.slice(prev.length) } });
      prev = p;
    }
  }
  async think(parts: string[]) {
    const c = this.cur();
    let prev = "";
    for (const p of parts) {
      c.conn.update(c.sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: p.slice(prev.length) } });
      prev = p;
    }
  }
  /** A tool call starts (status in_progress) and stays open. */
  toolStart(id: string, name: string, input: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
    const c = this.cur();
    c.conn.update(c.sessionId, { sessionUpdate: "tool_call", toolCallId: id, name, title: name, status: "in_progress", rawInput: input, ...extra });
  }
  toolEnd(id: string, result: { output: string; isError?: boolean }) {
    const c = this.cur();
    c.conn.update(c.sessionId, { sessionUpdate: "tool_call_update", toolCallId: id, status: result.isError ? "failed" : "completed", rawOutput: { output: result.output } });
  }
  async tool(id: string, name: string, result: { output: string; isError?: boolean }) {
    this.toolStart(id, name);
    this.toolEnd(id, result);
  }
  /** The prompt ends (end_turn, or `stopReason`); a turn the agent started by itself just goes quiet after a usage update. */
  async finish(stopReason = "end_turn", usage: Record<string, number> = { inputTokens: 100, outputTokens: 20, cachedReadTokens: 60, cachedWriteTokens: 5, totalTokens: 185 }) {
    const c = this.cur();
    c.conn.update(c.sessionId, { sessionUpdate: "usage_update", used: 1200, size: 200000 });
    if (c.promptId !== null) {
      c.conn.write({ jsonrpc: "2.0", id: c.promptId, result: { stopReason, usage } });
      c.promptId = null;
    }
  }
  /** The prompt fails with a JSON-RPC error. */
  failPrompt(code: number, message: string) {
    const c = this.cur();
    if (c.promptId === null) throw new Error("no prompt waits");
    c.conn.write({ jsonrpc: "2.0", id: c.promptId, error: { code, message } });
    c.promptId = null;
  }
  /** Speaks by itself on a session of its own while no prompt runs. */
  async notice(text: string) {
    const conn = this.latest();
    const sessionId = `bg${++this.bg}`;
    this.current = { conn, sessionId, promptId: null };
    conn.update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
  }
  async ask(tool: string, input: Record<string, unknown>): Promise<{ allow: boolean }> {
    const c = this.cur();
    const r = await c.conn.request("session/request_permission", {
      sessionId: c.sessionId,
      toolCall: { toolCallId: `perm-${tool}`, name: tool, title: tool, kind: "edit", rawInput: input },
      options: [
        { optionId: "yes", name: "Allow", kind: "allow_once" },
        { optionId: "always", name: "Always", kind: "allow_always" },
        { optionId: "no", name: "Reject", kind: "reject_once" },
      ],
    });
    const outcome = (r.result as { outcome?: { outcome?: string; optionId?: string } })?.outcome;
    return { allow: outcome?.outcome === "selected" && (outcome.optionId === "yes" || outcome.optionId === "always") };
  }
  /** Like ask, with the raw outcome. */
  async askRaw(tool: string, input: Record<string, unknown>) {
    const c = this.cur();
    const r = await c.conn.request("session/request_permission", {
      sessionId: c.sessionId,
      toolCall: { toolCallId: `perm-${tool}`, name: tool, title: tool, kind: "edit", rawInput: input },
      options: [
        { optionId: "yes", name: "Allow", kind: "allow_once" },
        { optionId: "no", name: "Reject", kind: "reject_once" },
      ],
    });
    return (r.result as { outcome?: unknown })?.outcome;
  }
}

export const TEST_TIMEOUTS = { startupMs: 5000, interruptGraceMs: 1500, killGraceMs: 300, settleDelayMs: 10, quietLimitMs: 3000, requestMs: 5000 };

/**
 * A session on the fake agent whose `send` resolves once the agent holds the message (as the conformance suite's
 * puppet expects: the model has it when send's promise is kept).
 */
export function waitingSend(session: AcpEngineSession, agent: FakeAgent, delivered: Set<string>, counter: { turns: number }): EngineSession {
  return {
    caps: session.caps,
    async send(message: EngineMessage): Promise<EngineAccepted> {
      const r = await session.send(message);
      if ((r.accepted === "turn" || r.accepted === "into-turn") && !delivered.has(message.id)) {
        delivered.add(message.id);
        const k = counter.turns++;
        await until(() => agent.prompts.length > k, "the agent holding the message");
      }
      return r;
    },
    interrupt: () => session.interrupt(),
    permission: (id, answer) => session.permission!(id, answer),
    configure: (c) => session.configure!(c),
    on: (l) => session.on(l),
    park: () => session.park(),
    close: () => session.close(),
  };
}

/** The conformance suite's bench: agy's rules on the fake agent. */
export async function acpBench(cleanup: Array<() => Promise<unknown>>, extra: Partial<AcpOptions> = {}, agentOptions: FakeAgentOptions = {}) {
  const agent = await new FakeAgent(agentOptions).listen();
  cleanup.push(() => agent.close());
  const delivered = new Set<string>();
  const counter = { turns: 0 };
  const open = async () => {
    const s = acpSession({ ...agent.sessionOptions(), rules: ANTIGRAVITY_RULES, timeouts: TEST_TIMEOUTS, known: (id) => delivered.has(id), ...extra });
    cleanup.push(() => s.close());
    // Running before the first message: a turn the agent starts by itself (C9) needs it.
    await s.start();
    return s;
  };
  let raw = await open();
  return {
    agent,
    raw: () => raw,
    session: waitingSend(raw, agent, delivered, counter),
    puppet: {
      received: () => agent.received,
      say: (p: string[]) => agent.say(p),
      think: (p: string[]) => agent.think(p),
      tool: (id: string, name: string, r: { output: string; isError?: boolean }) => agent.tool(id, name, r),
      finish: () => agent.finish(),
      notice: (t: string) => agent.notice(t),
      deaf: () => void (agent.deaf = true),
      ask: (tool: string, input: Record<string, unknown>) => agent.ask(tool, input),
      images: () => agent.prompts.flatMap((p) => p.blocks.flatMap((b) => (b.type === "image" ? [{ data: String((b as { data?: unknown }).data), mimeType: String((b as { mimeType?: unknown }).mimeType) }] : []))),
    },
    async reopen() {
      await raw.close();
      raw = await open();
      return waitingSend(raw, agent, delivered, counter);
    },
  };
}
