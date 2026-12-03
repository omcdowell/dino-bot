/**
 * JSON-RPC 2.0 over an ACP agent's stdio: one JSON message per line, both ways (the Agent Client Protocol's stdio
 * transport). Requests both ways, notifications both ways. Lines are handled one at a time in the order they came, so
 * a prompt's response is handled after every update the agent sent before it.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

/** The transport closed (the process exited, or was closed) while a request waited. */
export class RpcClosed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RpcClosed";
  }
}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout | null };

export interface RpcHandlers {
  /** A request from the agent; what it resolves with is the result, what it throws (RpcError) the error. */
  request(method: string, params: unknown): Promise<unknown>;
  notification(method: string, params: unknown): void;
}

export interface AgentProcess {
  readonly rpc: Rpc;
  readonly pid: number | undefined;
  /** Resolves when the process has exited, with how. */
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** The end of what the process wrote to stderr (for an error message). */
  stderr(): string;
  /** SIGTERM, then SIGKILL after `killGraceMs` if it is still there. Resolves once it has exited. */
  stop(killGraceMs: number): Promise<void>;
}

export class Rpc {
  private next = 1;
  private readonly pending = new Map<number | string, Pending>();
  private closedWith: string | null = null;

  constructor(
    private readonly write: (line: string) => void,
    private readonly handlers: RpcHandlers,
  ) {}

  get closed(): boolean {
    return this.closedWith !== null;
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    if (this.closedWith !== null) return Promise.reject(new RpcClosed(this.closedWith));
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new RpcError(-32001, `${method} got no answer within ${Math.round(timeoutMs / 1000)} s`));
          }, timeoutMs)
        : null;
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.closedWith === null) this.send({ jsonrpc: "2.0", method, params });
  }

  /** One line the agent wrote. Not JSON-RPC: ignored (an agent may log to stdout by mistake). */
  receive(line: string): void {
    if (!line.trim()) return;
    let msg: { id?: number | string | null; method?: unknown; params?: unknown; result?: unknown; error?: { code?: number; message?: string; data?: unknown } };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (typeof msg.method === "string") {
      if (msg.id === undefined || msg.id === null) {
        this.handlers.notification(msg.method, msg.params);
        return;
      }
      const id = msg.id;
      this.handlers.request(msg.method, msg.params).then(
        (result) => this.send({ jsonrpc: "2.0", id, result: result ?? null }),
        (error: unknown) =>
          this.send({
            jsonrpc: "2.0",
            id,
            error: error instanceof RpcError ? { code: error.code, message: error.message, ...(error.data !== undefined ? { data: error.data } : {}) } : { code: -32603, message: (error as Error)?.message ?? String(error) },
          }),
      );
      return;
    }
    if (msg.id === undefined || msg.id === null) return;
    const waiting = this.pending.get(msg.id);
    if (!waiting) return;
    this.pending.delete(msg.id);
    if (waiting.timer) clearTimeout(waiting.timer);
    if (msg.error) waiting.reject(new RpcError(msg.error.code ?? -32603, msg.error.message ?? "the agent reported an error", msg.error.data));
    else waiting.resolve(msg.result);
  }

  /** Every waiting request fails; nothing more is sent. */
  close(why: string): void {
    if (this.closedWith !== null) return;
    this.closedWith = why;
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new RpcClosed(why));
    }
    this.pending.clear();
  }

  private send(msg: unknown): void {
    if (this.closedWith !== null) return;
    try {
      this.write(`${JSON.stringify(msg)}\n`);
    } catch (error) {
      this.close(`could not write to the agent: ${(error as Error).message}`);
    }
  }
}

/** Starts an ACP agent (e.g. `agy acp`) and speaks JSON-RPC with it over its stdio. */
export function startAgent(command: string, args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv }, handlers: RpcHandlers): AgentProcess {
  const child: ChildProcess = spawn(command, args, { cwd: options.cwd, env: options.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] });
  let err = "";
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (d: string) => {
    err = (err + d).slice(-4000);
  });
  // A write after the process died is an EPIPE on the stream, not a throw: Rpc closes on exit.
  child.stdin!.on("error", () => {});
  const rpc = new Rpc((line) => void child.stdin!.write(line), handlers);
  const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
  lines.on("line", (line) => rpc.receive(line));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("error", (error) => {
      err = (err + `\n${error.message}`).slice(-4000);
      rpc.close(`${command} did not start: ${error.message}`);
      resolve({ code: null, signal: null });
    });
    child.once("exit", (code, signal) => {
      // Lines still in the pipe are read before the close: the agent's last words count.
      lines.once("close", () => rpc.close(`${command} exited (${signal ?? `code ${code}`})`));
      if (child.stdout!.readableEnded) rpc.close(`${command} exited (${signal ?? `code ${code}`})`);
      resolve({ code, signal });
    });
  });
  let stopping: Promise<void> | null = null;
  return {
    rpc,
    pid: child.pid,
    exited,
    stderr: () => err.trim(),
    stop(killGraceMs) {
      if (stopping) return stopping;
      stopping = (async () => {
        if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
          rpc.close("closed");
          return;
        }
        child.stdin!.end();
        child.kill("SIGTERM");
        let timer: NodeJS.Timeout | undefined;
        const killed = await Promise.race([exited.then(() => false), new Promise<boolean>((r) => (timer = setTimeout(() => r(true), killGraceMs)))]);
        clearTimeout(timer);
        if (killed) {
          // Wedged: it ignored SIGTERM.
          child.kill("SIGKILL");
          await exited;
        }
        rpc.close("closed");
      })();
      return stopping;
    },
  };
}
