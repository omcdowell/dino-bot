/**
 * Cache marks inside the OptChat view for a Claude Code bot behind an Anthropic API proxy (opt-in: `cc.viewCache` in
 * the bot's .bot.json, or DINOBOT_CC_VIEW_CACHE=1).
 *
 * Each turn Claude Code sends [tools][system][<chat>view</chat>][new message] and marks the system prompt and the end
 * of the request only, so the view, which the compactor changes between turns, is written to the cache again whole.
 * No mod hook sees or edits the main thread's request (turn.step pins the messages; session.compact hands back plain
 * text), so the marks go on here: a loopback HTTP shim in the daemon, in front of the bot's `cc.baseUrl`. It cuts the
 * view into pi-optchat's 4-line blocks (cache.ts viewBlocks, the same cut a pi bot's turn and the compactor use) and
 * marks the last whole one; the next turn, whose view kept that prefix, reads it from cache (Anthropic looks back 20
 * blocks from a mark). The text is kept byte for byte; only block splits and one mark change. At most 4 marks: an
 * earlier system mark gives way. On any doubt the body goes on unchanged; responses (streams, errors) pass through.
 *
 * The shim's URL is `http://127.0.0.1:<port>/vc/<sig>/<upstream, base64url>`: the upstream is in the path, so a TUI
 * started before a daemon restart still reaches it; `sig` (HMAC with a key kept in <stateDir>/view-cache.json, 0600,
 * with the port) lets only upstreams the daemon handed out through. The port is kept across restarts too.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { type ClientRequest, createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import { viewBlocks } from "pi-optchat/api";

type Rec = Record<string, unknown>;
const record = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

/** Anthropic's limit on cache_control marks per request. */
export const MAX_MARKS = 4;
const OPEN = "<chat>\n";
const CLOSE = "\n</chat>";

/** Where the view's `</chat>` line ends in `text` (just after it), or -1. The line stands alone: nothing else on it. */
export function viewEnd(text: string): number {
  if (!text.startsWith(OPEN)) return -1;
  for (let at = text.indexOf(CLOSE); at >= 0; at = text.indexOf(CLOSE, at + 1)) {
    const end = at + CLOSE.length;
    if (end === text.length || text[end] === "\n") return end;
  }
  return -1;
}

/**
 * The text block holding a view as blocks: the view cut as pi-optchat cuts it (viewBlocks), whatever follows `</chat>`
 * (the previous exchange, the new message) joined to the last piece. `whole` as in viewBlocks: the last whole block
 * takes the mark. Null when the text holds no view.
 */
export function cutView(text: string): { blocks: string[]; whole: number } | null {
  const end = viewEnd(text);
  if (end < 0) return null;
  const { blocks, whole } = viewBlocks(text.slice(0, end));
  blocks[blocks.length - 1] += text.slice(end);
  return { blocks, whole };
}

type Mark = { owner: Rec; where: "tools" | "system" | "messages" | "top" };

/** Every cache_control in the request, in the order the API reads them (tools, system, messages; the top-level one last). */
function marksOf(payload: Rec): Mark[] {
  const out: Mark[] = [];
  const blocks = (list: unknown, where: Mark["where"]) => {
    if (Array.isArray(list)) for (const b of list) if (record(b) && b.cache_control !== undefined) out.push({ owner: b, where });
  };
  blocks(payload.tools, "tools");
  blocks(payload.system, "system");
  if (Array.isArray(payload.messages))
    for (const m of payload.messages) {
      if (!record(m)) continue;
      if (m.cache_control !== undefined) out.push({ owner: m, where: "messages" });
      blocks(m.content, "messages");
    }
  if (payload.cache_control !== undefined) out.push({ owner: payload, where: "top" });
  return out;
}

const ttlOf = (cc: unknown) => (record(cc) && cc.ttl === "1h" ? 3600 : 300);

export type MarkResult = { marked: true; whole: number; marks: number; dropped: number } | { marked: false; why: string };

/**
 * Puts a mark on the view's last whole 4-line block in a Messages API request, in place. Changes nothing (and says
 * why) when it is not a turn with a view: no tools (a compaction or other side call), no view in the first user
 * message, a view under 4 lines, or no way to stay within 4 marks with the TTLs in order (1h before 5m).
 */
export function markView(payload: unknown): MarkResult {
  if (!record(payload) || !Array.isArray(payload.messages)) return { marked: false, why: "not a messages request" };
  if (!Array.isArray(payload.tools) || !payload.tools.length) return { marked: false, why: "no tools" };
  const first = payload.messages.find((m) => record(m) && m.role === "user");
  if (!record(first)) return { marked: false, why: "no user message" };
  const content: unknown[] = typeof first.content === "string" ? [{ type: "text", text: first.content }] : Array.isArray(first.content) ? first.content : [];
  const at = content.findIndex((b) => record(b) && b.type === "text" && typeof b.text === "string" && b.text.startsWith(OPEN));
  if (at < 0) return { marked: false, why: "no view" };
  const block = content[at] as Rec;
  const keys = Object.keys(block).filter((k) => k !== "type" && k !== "text" && k !== "cache_control");
  if (keys.length) return { marked: false, why: `view block has ${keys.join(",")}` };
  const cut = cutView(block.text as string);
  if (!cut) return { marked: false, why: "no </chat>" };
  if (!cut.whole) return { marked: false, why: "view under 4 lines" };

  // The view's mark copies the next mark after it (Claude Code's on the end of the request), so TTLs stay in order.
  const before = marksOf(payload);
  const next = before.find((m) => m.where === "messages" || m.where === "top") ?? before.at(-1);
  const mark = next ? structuredClone(next.owner.cache_control) : { type: "ephemeral" };
  if (!record(mark) || mark.type !== "ephemeral") return { marked: false, why: "unknown mark" };

  const pieces: Rec[] = cut.blocks.map((text, j) => ({ type: "text", text, ...(j === cut.whole - 1 ? { cache_control: mark } : {}) }));
  if (block.cache_control !== undefined) {
    const last = pieces.at(-1)!;
    if (last.cache_control !== undefined) return { marked: false, why: "view block already marked at its end" };
    last.cache_control = block.cache_control;
  }
  const nextContent = [...content.slice(0, at), ...pieces, ...content.slice(at + 1)];

  // Within 4 marks: system marks give way, earliest first, keeping the last (it caches tools and system together).
  const prior = before.length;
  const system = before.filter((m) => m.where === "system");
  const drop: Mark[] = [];
  while (prior + 1 - drop.length > MAX_MARKS && drop.length < system.length - 1) drop.push(system[drop.length]!);
  if (prior + 1 - drop.length > MAX_MARKS) return { marked: false, why: `${prior} marks already` };

  // The marks as they would be sent, in request order: within 4, and a 1h one never after a 5m one.
  const order = before.filter((m) => !drop.includes(m) && (m.where === "tools" || m.where === "system")).map((m) => ttlOf(m.owner.cache_control));
  for (const m of payload.messages) {
    if (!record(m)) continue;
    if (m.cache_control !== undefined) order.push(ttlOf(m.cache_control));
    const list = m === first ? nextContent : m.content;
    if (Array.isArray(list)) for (const b of list) if (record(b) && b.cache_control !== undefined) order.push(ttlOf(b.cache_control));
  }
  if (payload.cache_control !== undefined) order.push(ttlOf(payload.cache_control));
  for (let k = 1; k < order.length; k++) if (order[k]! > order[k - 1]!) return { marked: false, why: "TTL order" };
  if (order.length > MAX_MARKS) return { marked: false, why: "too many marks" };

  for (const m of drop) delete m.owner.cache_control;
  first.content = nextContent;
  return { marked: true, whole: cut.whole, marks: order.length, dropped: drop.length };
}

/**
 * The body a request goes on with: marked when it is a JSON Messages request with a view, else exactly `body`.
 * Never throws.
 */
export function rewriteBody(body: Buffer, headers: IncomingMessage["headers"] = {}): { body: Buffer; result: MarkResult } {
  try {
    const enc = String(headers["content-encoding"] ?? "identity").toLowerCase();
    if (enc !== "identity") return { body, result: { marked: false, why: `content-encoding ${enc}` } };
    const type = String(headers["content-type"] ?? "application/json").toLowerCase();
    if (!type.includes("json")) return { body, result: { marked: false, why: "not json" } };
    const payload: unknown = JSON.parse(body.toString("utf8"));
    const result = markView(payload);
    if (!result.marked) return { body, result };
    return { body: Buffer.from(JSON.stringify(payload), "utf8"), result };
  } catch (error) {
    return { body, result: { marked: false, why: `parse: ${String((error as Error)?.message ?? error).slice(0, 80)}` } };
  }
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer", "host", "content-length"]);
const MAX_BODY = 64 * 1024 * 1024;

export interface ViewCacheOptions {
  /** Where view-cache.json (port, key) and view-cache.jsonl (one line per request: marked or why not) go. */
  stateDir: string;
  /** A port to try first when none is kept (tests: 0, any). */
  port?: number;
  /** Bodies over this many bytes go up unchanged as they come, not held (default 64 MB; tests: small). */
  maxBody?: number;
  warn?: (line: string) => void;
}

/** The shim (one per daemon, started on the first bot that asks for it). */
export class ViewCacheShim {
  private server: Server | null = null;
  private starting: Promise<number | null> | null = null;
  private key: Buffer | null = null;
  private port = 0;
  constructor(private readonly opts: ViewCacheOptions) {}

  private get file() {
    return join(this.opts.stateDir, "view-cache.json");
  }

  private sig(upstream: string) {
    return createHmac("sha256", this.key!).update(upstream).digest("base64url").slice(0, 22);
  }

  /** The URL a bot's Claude Code uses for `upstream` (its cc.baseUrl), or null when the shim cannot listen. */
  async route(upstream: string): Promise<string | null> {
    if (!/^https?:\/\/\S+$/.test(upstream)) return null;
    const port = await this.start();
    if (!port) return null;
    const base = upstream.replace(/\/+$/, "");
    return `http://127.0.0.1:${port}/vc/${this.sig(base)}/${b64(base)}`;
  }

  private start(): Promise<number | null> {
    return (this.starting ??= this.listen().catch((error) => {
      this.opts.warn?.(`cc view cache: shim not started (${String((error as Error)?.message ?? error)}); bots go to their proxy directly`);
      this.starting = null;
      return null;
    }));
  }

  private async listen(): Promise<number> {
    mkdirSync(this.opts.stateDir, { recursive: true, mode: 0o700 });
    let kept: { port?: unknown; key?: unknown } = {};
    try {
      kept = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {}
    this.key = typeof kept.key === "string" && kept.key.length >= 32 ? Buffer.from(kept.key, "base64url") : randomBytes(32);
    const tryPort = (port: number) =>
      new Promise<Server>((resolve, reject) => {
        const server = createServer((req, res) => this.serve(req, res));
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => resolve(server));
      });
    const want = typeof kept.port === "number" && kept.port > 0 ? kept.port : (this.opts.port ?? 0);
    let server: Server | null = null;
    let last: unknown;
    // The kept port: a plugin reload's old shim may hold it a moment longer.
    for (let k = 0; k < (want ? 10 : 1) && !server; k++) {
      if (k) await new Promise((r) => setTimeout(r, 200));
      server = await tryPort(want).catch((error) => ((last = error), null));
    }
    if (!server) {
      const error = last;
      if (!want) throw error;
      // The kept port is taken: a new one (TUIs started on the old one reach their proxy again once restarted).
      this.opts.warn?.(`cc view cache: port ${want} is taken (${String((error as Error)?.message ?? error)}); using another`);
      server = await tryPort(0);
    }
    server.unref();
    this.server = server;
    this.port = (server.address() as { port: number }).port;
    if (kept.port !== this.port || kept.key !== this.key.toString("base64url")) {
      writeFileSync(`${this.file}.tmp`, JSON.stringify({ port: this.port, key: this.key.toString("base64url") }) + "\n", { mode: 0o600 });
      chmodSync(`${this.file}.tmp`, 0o600);
      renameSync(`${this.file}.tmp`, this.file);
    }
    return this.port;
  }

  private log(line: Rec) {
    const file = join(this.opts.stateDir, "view-cache.jsonl");
    try {
      if (statSync(file).size > 4 * 1024 * 1024) renameSync(file, `${file}.1`);
    } catch {}
    try {
      appendFileSync(file, JSON.stringify({ t: new Date().toISOString(), ...line }) + "\n", { mode: 0o600 });
    } catch {}
  }

  private fail(res: ServerResponse, status: number, message: string) {
    if (res.headersSent) return void res.destroy();
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type: status === 502 ? "api_error" : "invalid_request_error", message: `DinoBot view cache: ${message}` } }));
  }

  private serve(req: IncomingMessage, res: ServerResponse) {
    const m = /^\/vc\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)(\/.*)?$/.exec((req.url ?? "/").split("?")[0]!);
    let upstream = "";
    try {
      upstream = m ? Buffer.from(m[2]!, "base64url").toString("utf8") : "";
    } catch {}
    const want = upstream && this.key ? Buffer.from(this.sig(upstream)) : null;
    const given = Buffer.from(m?.[1] ?? "");
    if (!m || !want || want.length !== given.length || !timingSafeEqual(want, given) || !/^https?:\/\/\S+$/.test(upstream)) {
      req.resume();
      return this.fail(res, 404, "unknown route");
    }
    const rest = (req.url ?? "/").slice(`/vc/${m[1]}/${m[2]}`.length) || "/";
    const target = new URL(upstream + rest);
    const isMessages = req.method === "POST" && /\/v1\/messages(\?|$)/.test(target.pathname + (target.search ? "?" : ""));
    const limit = this.opts.maxBody ?? MAX_BODY;
    const open = (contentLength: string | undefined): ClientRequest => {
      const headers: Rec = {};
      for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k.toLowerCase()) && v !== undefined) headers[k] = v;
      headers.host = target.host;
      if (contentLength !== undefined) headers["content-length"] = contentLength;
      const send = target.protocol === "https:" ? httpsRequest : httpRequest;
      const up = send(target.href, { method: req.method, headers: headers as Record<string, string> }, (ur) => {
        const back: Rec = {};
        for (const [k, v] of Object.entries(ur.headers)) if (!["connection", "keep-alive", "transfer-encoding"].includes(k) && v !== undefined) back[k] = v;
        res.writeHead(ur.statusCode ?? 502, back as Record<string, string>);
        ur.pipe(res);
        ur.on("error", () => res.destroy());
      });
      up.on("error", (error) => this.fail(res, 502, `upstream: ${error.message}`));
      res.on("close", () => {
        if (!res.writableFinished) up.destroy();
      });
      return up;
    };
    let chunks: Buffer[] = [];
    let size = 0;
    // Set once the body is over the limit: the rest streams up as it comes, unchanged and not held.
    let streaming: ClientRequest | null = null;
    req.on("data", (c: Buffer) => {
      if (streaming) {
        if (!streaming.write(c)) {
          req.pause();
          streaming.once("drain", () => req.resume());
        }
        return;
      }
      size += c.length;
      chunks.push(c);
      if (size <= limit) return;
      if (isMessages) this.log({ marked: false, why: `body over ${limit} bytes` });
      streaming = open(req.headers["content-length"]);
      for (const held of chunks) streaming.write(held);
      chunks = [];
    });
    req.on("error", () => res.destroy());
    req.on("end", () => {
      if (streaming) return void streaming.end();
      let body: Buffer = Buffer.concat(chunks);
      chunks = [];
      if (isMessages) {
        const out = rewriteBody(body, req.headers);
        body = out.body;
        this.log(out.result.marked ? { marked: true, whole: out.result.whole, marks: out.result.marks, dropped: out.result.dropped } : { marked: false, why: out.result.why });
      }
      open(String(body.length)).end(body);
    });
  }

  close() {
    this.server?.close();
    this.server = null;
    this.starting = null;
  }
}
