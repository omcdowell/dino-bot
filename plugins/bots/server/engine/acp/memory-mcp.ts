/**
 * The memory's tools (zoom, search_memory, date) as an MCP server, for an engine that takes tools only that way
 * (caps.hostTools "mcp": an ACP agent). One server per engine session, on loopback, behind a bearer token made for it;
 * each ACP session is given it in `session/new`. Streamable HTTP with JSON answers, and for an agent without HTTP MCP
 * a stdio bridge (a node one-liner, no file) that forwards each line to it.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** The memory's tools, as Claude Code's view mod gives them (claude-code/view/hooks/register.js MEMORY_TOOLS). */
export const MEMORY_TOOLS = [
  {
    name: "zoom",
    description: "Open the line id+n of the view into the two lines of n/2 under it; n = 1 gives the message whole.",
    inputSchema: { type: "object", properties: { id: { type: "integer", minimum: 0 }, n: { type: "integer", minimum: 1 } }, required: ["id", "n"] },
  },
  {
    name: "search_memory",
    description:
      "Last resort, only once zooming has failed: find original messages containing every term (case-insensitive), newest first. Each hit is id+0|kind date: snippet; zoom id 1 for the whole message. The view is your memory and its latest word on a thing is the truth: first find the latest mention there and zoom.",
    inputSchema: { type: "object", properties: { query: { type: "string", minLength: 1 }, limit: { type: "integer", minimum: 1, maximum: 100 } }, required: ["query"] },
  },
  {
    name: "date",
    description: "The date and time of message id.",
    inputSchema: { type: "object", properties: { id: { type: "integer", minimum: 0 } }, required: ["id"] },
  },
] as const;

export type MemoryToolCall = (name: string, args: Record<string, unknown>) => { text: string; isError?: boolean } | Promise<{ text: string; isError?: boolean }>;

/** An MCP server as ACP's `session/new` takes it. */
export type AcpMcpServer =
  | { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
  | { type: "http"; name: string; url: string; headers: Array<{ name: string; value: string }> };

export interface MemoryMcp {
  readonly url: string;
  /** The server for an agent: over HTTP when it takes HTTP MCP servers, else through the stdio bridge. */
  server(agent: { http: boolean }): AcpMcpServer;
  close(): Promise<void>;
}

const MCP_PROTOCOL = "2025-06-18";

// The stdio bridge: each line in is POSTed to the server; each answer goes out as one line. A notification (no id)
// gets no line back.
const BRIDGE = `const r=require("node:readline").createInterface({input:process.stdin});const u=process.env.OPTCHAT_MCP_URL,t=process.env.OPTCHAT_MCP_TOKEN;let q=Promise.resolve();r.on("line",l=>{if(!l.trim())return;q=q.then(async()=>{try{const x=await fetch(u,{method:"POST",headers:{"content-type":"application/json",accept:"application/json, text/event-stream",authorization:"Bearer "+t},body:l});const b=await x.text();if(b.trim())process.stdout.write(b.trim().replace(/\\n/g," ")+"\\n")}catch(e){let id=null;try{id=JSON.parse(l).id??null}catch{}if(id!==null)process.stdout.write(JSON.stringify({jsonrpc:"2.0",id,error:{code:-32603,message:String(e&&e.message||e)}})+"\\n")}})});r.on("close",()=>q.then(()=>process.exit(0)));`;

/** Starts the memory's MCP server for one engine session; `call` answers a tool call (MemoryHost.tool). */
export async function startMemoryMcp(call: MemoryToolCall, options: { name?: string; node?: string } = {}): Promise<MemoryMcp> {
  const name = options.name ?? "optchat";
  const token = randomBytes(24).toString("hex");
  const expected = Buffer.from(`Bearer ${token}`);
  const authorized = (req: IncomingMessage) => {
    const got = Buffer.from(String(req.headers.authorization ?? ""));
    return got.length === expected.length && timingSafeEqual(got, expected);
  };
  const answer = async (msg: { id?: unknown; method?: unknown; params?: unknown }): Promise<unknown> => {
    const id = msg.id;
    if (id === undefined || id === null) return null; // notifications/initialized and the like
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
    switch (msg.method) {
      case "initialize":
        return ok({ protocolVersion: MCP_PROTOCOL, capabilities: { tools: {} }, serverInfo: { name, version: "1" } });
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: MEMORY_TOOLS });
      case "tools/call": {
        const p = (msg.params ?? {}) as { name?: unknown; arguments?: unknown };
        if (typeof p.name !== "string" || !MEMORY_TOOLS.some((t) => t.name === p.name)) return fail(-32602, `unknown tool ${String(p.name)}`);
        const args = p.arguments && typeof p.arguments === "object" ? (p.arguments as Record<string, unknown>) : {};
        try {
          const r = await call(p.name, args);
          return ok({ content: [{ type: "text", text: r.text }], ...(r.isError ? { isError: true } : {}) });
        } catch (error) {
          return ok({ content: [{ type: "text", text: (error as Error).message }], isError: true });
        }
      }
      default:
        return fail(-32601, `no method ${String(msg.method)}`);
    }
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!authorized(req)) {
      res.writeHead(401).end();
      return;
    }
    if (req.method !== "POST") {
      // No server-to-client stream: this server never sends anything unasked.
      res.writeHead(405, { allow: "POST" }).end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > 1_000_000) req.destroy();
      else chunks.push(c);
    });
    req.on("end", async () => {
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "not JSON" } }));
        return;
      }
      const batch = Array.isArray(body);
      const msgs: unknown[] = Array.isArray(body) ? body : [body];
      const out = (await Promise.all(msgs.map((m) => answer((m ?? {}) as { id?: unknown; method?: unknown; params?: unknown })))).filter((x) => x !== null);
      if (!out.length) {
        res.writeHead(202).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(batch ? out : out[0]));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  return {
    url,
    server(agent) {
      if (agent.http) return { type: "http", name, url, headers: [{ name: "Authorization", value: `Bearer ${token}` }] };
      return {
        name,
        command: options.node ?? process.execPath,
        args: ["-e", BRIDGE],
        env: [
          { name: "OPTCHAT_MCP_URL", value: url },
          { name: "OPTCHAT_MCP_TOKEN", value: token },
        ],
      };
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
