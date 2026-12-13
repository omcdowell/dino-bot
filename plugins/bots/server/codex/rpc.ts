/**
 * Minimal JSON-RPC 2.0 client over stdio for `codex app-server --stdio`.
 *
 * Manages one child process (or an injected test stream pair), correlates request/response ids,
 * dispatches server notifications and server-initiated requests (approvals), buffers recent stderr
 * for actionable error messages, and shuts down cleanly.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { codexEnv, findCodex, type Env } from "./cli";

export interface RpcMessage {
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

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

export interface RpcTransport {
  stdin: Writable;
  stdout: Readable;
  stderr?: Readable;
  close(): Promise<void>;
  onExit(cb: (code: number | null, signal: NodeJS.Signals | null, err?: Error) => void): void;
}

export interface CodexRpcOptions {
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Env;
  /** Test seam: provide a custom stdio transport instead of spawning `codex app-server`. */
  transport?: () => RpcTransport;
  /** Default request timeout in milliseconds. */
  timeoutMs?: number;
}

export interface CodexRpcClient {
  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
  notify(method: string, params?: unknown): void;
  respond(id: string | number, result: unknown): void;
  respondError(id: string | number, code: number, message: string): void;
  onNotification(listener: (method: string, params: unknown) => void): () => void;
  onServerRequest(listener: (id: string | number, method: string, params: unknown) => void): () => void;
  onExit(listener: (reason: string) => void): () => void;
  stderrTail(): string;
  readonly closed: boolean;
  close(): Promise<void>;
}

const MAX_STDERR_LINES = 40;

function spawnTransport(command: string, args: string[], cwd: string | undefined, env: Env): RpcTransport {
  const child: ChildProcess = spawn(command, args, {
    cwd,
    env: codexEnv(env) as NodeJS.ProcessEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let exited = false;
  const exitListeners = new Set<(code: number | null, signal: NodeJS.Signals | null, err?: Error) => void>();
  const fire = (code: number | null, signal: NodeJS.Signals | null, err?: Error) => {
    if (exited) return;
    exited = true;
    for (const l of [...exitListeners]) l(code, signal, err);
  };
  child.on("error", (err) => fire(null, null, err));
  child.on("close", (code, signal) => fire(code, signal));
  return {
    stdin: child.stdin!,
    stdout: child.stdout!,
    stderr: child.stderr!,
    onExit(cb) {
      exitListeners.add(cb);
    },
    async close() {
      if (exited) return;
      try {
        child.stdin?.end();
      } catch {
        // Already closed.
      }
      await new Promise<void>((resolve) => {
        if (exited) return resolve();
        const done = () => {
          clearTimeout(termTimer);
          clearTimeout(killTimer);
          resolve();
        };
        exitListeners.add(() => done());
        const termTimer = setTimeout(() => {
          if (!exited) child.kill("SIGTERM");
        }, 500);
        const killTimer = setTimeout(() => {
          if (!exited) child.kill("SIGKILL");
          done();
        }, 3000);
      });
    },
  };
}

export async function connectCodexRpc(options: CodexRpcOptions = {}): Promise<CodexRpcClient> {
  const env = options.env ?? process.env;
  const transport = options.transport
    ? options.transport()
    : (() => {
        const bin = options.command ?? findCodex(env);
        if (!bin) throw new Error("codex is not installed (set CODEX_BIN or install @openai/codex)");
        return spawnTransport(bin, options.args ?? ["app-server", "--stdio"], options.cwd, env);
      })();

  let nextId = 1;
  let closed = false;
  const defaultTimeoutMs = options.timeoutMs ?? 60_000;
  const pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  const notifListeners = new Set<(method: string, params: unknown) => void>();
  const reqListeners = new Set<(id: string | number, method: string, params: unknown) => void>();
  const exitListeners = new Set<(reason: string) => void>();
  const stderrLines: string[] = [];

  const stderrTail = () => stderrLines.join("\n").trim();

  const rejectAll = (reason: string) => {
    for (const [key, entry] of [...pending.entries()]) {
      pending.delete(key);
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
  };

  const writeLine = (payload: Record<string, unknown>) => {
    if (closed) throw new Error("codex app-server connection is closed");
    transport.stdin.write(`${JSON.stringify(payload)}\n`);
  };

  transport.stdin.on("error", () => {});

  if (transport.stderr) {
    const errRl = createInterface({ input: transport.stderr });
    errRl.on("line", (line) => {
      stderrLines.push(line);
      if (stderrLines.length > MAX_STDERR_LINES) stderrLines.shift();
    });
  }

  const rl = createInterface({ input: transport.stdout });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: RpcMessage;
    try {
      msg = JSON.parse(trimmed) as RpcMessage;
    } catch {
      return;
    }
    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && typeof msg.method === "string") {
      for (const l of [...reqListeners]) l(msg.id!, msg.method, msg.params);
      return;
    }
    if (hasId) {
      const key = String(msg.id);
      const entry = pending.get(key);
      if (!entry) return;
      pending.delete(key);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new RpcError(typeof msg.error.code === "number" ? msg.error.code : -32603, msg.error.message ?? "codex app-server error", msg.error.data));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (typeof msg.method === "string") {
      for (const l of [...notifListeners]) l(msg.method, msg.params);
    }
  });

  transport.onExit((code, signal, err) => {
    if (closed) return;
    closed = true;
    rl.close();
    const tail = stderrTail();
    const base = err ? err.message : signal ? `killed (${signal})` : `exited with ${code ?? "unknown"}`;
    const reason = tail ? `codex app-server ${base}: ${tail.slice(-400)}` : `codex app-server ${base}`;
    rejectAll(reason);
    for (const l of [...exitListeners]) l(reason);
  });

  const client: CodexRpcClient = {
    get closed() {
      return closed;
    },
    request<T = unknown>(method: string, params?: unknown, timeoutMs = defaultTimeoutMs): Promise<T> {
      if (closed) return Promise.reject(new Error("codex app-server connection is closed"));
      const id = nextId++;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(String(id));
          reject(new Error(`codex app-server timed out on ${method}`));
        }, timeoutMs);
        pending.set(String(id), {
          resolve: (v) => resolve(v as T),
          reject,
          timer,
        });
        try {
          writeLine({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
        } catch (err) {
          pending.delete(String(id));
          clearTimeout(timer);
          reject(err as Error);
        }
      });
    },
    notify(method: string, params?: unknown) {
      if (closed) return;
      writeLine({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
    },
    respond(id: string | number, result: unknown) {
      if (closed) return;
      writeLine({ jsonrpc: "2.0", id, result });
    },
    respondError(id: string | number, code: number, message: string) {
      if (closed) return;
      writeLine({ jsonrpc: "2.0", id, error: { code, message } });
    },
    onNotification(listener) {
      notifListeners.add(listener);
      return () => void notifListeners.delete(listener);
    },
    onServerRequest(listener) {
      reqListeners.add(listener);
      return () => void reqListeners.delete(listener);
    },
    onExit(listener) {
      exitListeners.add(listener);
      return () => void exitListeners.delete(listener);
    },
    stderrTail,
    async close() {
      if (closed) return;
      closed = true;
      rl.close();
      rejectAll("codex app-server closed");
      await transport.close();
    },
  };

  try {
    await client.request(
      "initialize",
      {
        clientInfo: { name: "dinobot", version: "1.0.0" },
        capabilities: { experimentalApi: true },
      },
      20_000,
    );
    client.notify("initialized", {});
  } catch (err) {
    await client.close();
    throw err;
  }

  return client;
}
