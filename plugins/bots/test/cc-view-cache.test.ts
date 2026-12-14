// View cache marks for a Claude Code bot behind a proxy (server/cc/view-cache.ts): the view's text is cut into
// pi-optchat's 4-line blocks byte for byte, its last whole block marked, at most 4 marks; anything odd goes through
// unchanged; the shim passes streams and errors through.
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { viewBlocks } from "pi-optchat/api";
import { cutView, markView, MAX_MARKS, rewriteBody, ViewCacheShim, viewEnd } from "../server/cc/view-cache";
import { ccProxyFor, CcLauncher } from "../server/cc/launch";

const TMP = join(import.meta.dirname, "..", ".test-tmp-cc-view-cache");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
after(() => rmSync(TMP, { recursive: true, force: true }));

const line = (i: number) => `${i}+1|user: message ${i} with a few words`;
const view = (n: number) => `<chat>\n${Array.from({ length: n }, (_, i) => line(i)).join("\n")}\n</chat>`;
type Block = { type: string; text?: string; cache_control?: { type: string; ttl?: string } };
type Msg = { role: string; content: string | Block[] };
type Payload = { model?: string; system?: Block[]; tools?: Array<Record<string, unknown>>; messages: Msg[]; cache_control?: unknown; stream?: boolean };
const marks = (v: unknown) => (JSON.stringify(v).match(/"cache_control"/g) ?? []).length;
const H1 = { type: "ephemeral", ttl: "1h" };

/** A turn's first request as Claude Code sends it for a bot (shape from a captured request: two marked system blocks, the end of the request marked). */
function ccTurn(viewText: string, opts: { ttl?: boolean; extraSystemMarks?: number } = {}): Payload {
  const cc = opts.ttl === false ? { type: "ephemeral" } : H1;
  const system: Block[] = [
    { type: "text", text: "x-anthropic-billing-header: cc_version=2" },
    { type: "text", text: "You are Claude Code.", cache_control: { ...cc } },
    { type: "text", text: "OptChat prompt", cache_control: { ...cc } },
  ];
  for (let k = 0; k < (opts.extraSystemMarks ?? 0); k++) system.splice(1, 0, { type: "text", text: `extra ${k}`, cache_control: { ...cc } });
  return {
    model: "claude-haiku-4-5",
    system,
    tools: [{ name: "Read", input_schema: { type: "object" } }],
    messages: [
      { role: "user", content: [{ type: "text", text: viewText }] },
      { role: "user", content: [{ type: "text", text: "What did we decide?", cache_control: { ...cc } }] },
    ],
    stream: true,
  };
}

describe("cutting the view", () => {
  it("is pi-optchat's cut, byte for byte, with what follows </chat> on the last piece", () => {
    for (let n = 0; n < 30; n++) {
      const v = view(n);
      const tail = "\n\nthe previous request\n</chat> quoted";
      const cut = cutView(v + tail)!;
      assert.equal(cut.blocks.join(""), v + tail);
      const pi = viewBlocks(v);
      assert.equal(cut.whole, pi.whole);
      assert.deepEqual(cut.blocks.slice(0, -1), pi.blocks.slice(0, -1));
      assert.equal(cut.whole, Math.floor(n / 4));
    }
  });
  it("finds the </chat> line, not one quoted inside a line", () => {
    const v = `<chat>\n0+1|he wrote </chat> once\n1+1|x\n</chat>`;
    assert.equal(viewEnd(v + "\n\nmore"), v.length);
    assert.equal(viewEnd("<chat>\n0+1|x\n</chat>x"), -1);
    assert.equal(viewEnd("no view"), -1);
    assert.equal(cutView("<chat>\nno end"), null);
  });
});

describe("marking a request", () => {
  it("marks the view's last whole block with Claude Code's own mark, 4 marks at most, text kept", () => {
    const v = view(30);
    const p = ccTurn(v);
    const r = markView(p);
    assert.equal(r.marked, true);
    const content = p.messages[0]!.content as Block[];
    assert.equal(content.map((b) => b.text).join(""), v);
    const at = content.findIndex((b) => b.cache_control);
    assert.equal(at, 6);
    assert.deepEqual(content[at]!.cache_control, H1);
    assert.equal(content.filter((b) => b.cache_control).length, 1);
    assert.equal(marks(p), MAX_MARKS);
    assert.ok(content[at]!.text!.endsWith(`${line(27)}\n`));
  });
  it("copies a 5-minute mark when Claude Code sends those", () => {
    const p = ccTurn(view(9), { ttl: false });
    assert.equal(markView(p).marked, true);
    assert.deepEqual((p.messages[0]!.content as Block[])[1]!.cache_control, { type: "ephemeral" });
  });
  it("gives up the earliest system mark when there would be 5, keeping the last", () => {
    const p = ccTurn(view(12), { extraSystemMarks: 1 });
    assert.equal(marks(p), 4);
    const r = markView(p);
    assert.ok(r.marked && r.dropped === 1);
    assert.equal(marks(p), 4);
    assert.ok(p.system!.at(-1)!.cache_control, "the last system mark stays");
  });
  it("a view in a string content, or one marked itself (view and message in one block), keeps every character", () => {
    const v = view(8) + "\n\nWhat now?";
    const p = ccTurn("");
    p.messages = [{ role: "user", content: v }];
    assert.equal(markView(p).marked, true);
    assert.equal((p.messages[0]!.content as Block[]).map((b) => b.text).join(""), v);
    const q = ccTurn("");
    q.messages = [{ role: "user", content: [{ type: "text", text: v, cache_control: H1 }] }];
    assert.equal(markView(q).marked, true);
    const c = q.messages[0]!.content as Block[];
    assert.deepEqual(c.map((b) => !!b.cache_control), [false, true, true]);
    assert.equal(marks(q), 4);
  });
  it("changes nothing on what is not a turn with a view", () => {
    const cases: Array<[string, () => unknown]> = [
      ["no tools (a compaction)", () => ({ ...ccTurn(view(9)), tools: [] })],
      ["no view", () => ccTurn("hello")],
      ["view under 4 lines", () => ccTurn(view(3))],
      ["no </chat>", () => ccTurn("<chat>\n0+1|x\n1+1|y\n2+1|z\n3+1|w\n")],
      ["too many marks", () => ({ ...ccTurn(view(9)), system: [{ type: "text", text: "a", cache_control: H1 }], tools: [{ name: "a", cache_control: H1 }, { name: "b", cache_control: H1 }, { name: "c", cache_control: H1 }] })],
      ["TTL order", () => ({ ...ccTurn(view(9), { ttl: false }), cache_control: H1 })],
      ["an image-like view block", () => {
        const p = ccTurn(view(9));
        (p.messages[0]!.content as Array<Record<string, unknown>>)[0]!.citations = [];
        return p;
      }],
      ["not an object", () => [1, 2]],
      ["no messages", () => ({ tools: [{}] })],
    ];
    for (const [name, make] of cases) {
      const p = make();
      const before = JSON.stringify(p);
      const r = markView(p);
      assert.equal(r.marked, false, name);
      assert.equal(JSON.stringify(p), before, `${name}: unchanged`);
    }
  });
  it("passes odd bodies through as the same bytes", () => {
    const odd = [Buffer.from("not json {"), Buffer.from(""), Buffer.from("null"), Buffer.from('{"messages": 3}'), Buffer.from(JSON.stringify(ccTurn("hi")))];
    for (const body of odd) assert.equal(rewriteBody(body).body, body);
    const gz = gzipSync(JSON.stringify(ccTurn(view(9))));
    assert.equal(rewriteBody(gz, { "content-encoding": "gzip" }).body, gz);
    const marked = rewriteBody(Buffer.from(JSON.stringify(ccTurn(view(9)))));
    assert.equal(marked.result.marked, true);
  });
});

describe("opting in", () => {
  it("is off unless the bot or the daemon's env says so", () => {
    const dir = join(TMP, "bot");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".bot.json"), JSON.stringify({ cc: { baseUrl: "http://gw:1/a" } }));
    assert.equal(ccProxyFor(dir, {})!.viewCache, undefined);
    assert.equal(ccProxyFor(dir, { DINOBOT_CC_VIEW_CACHE: "1" })!.viewCache, true);
    writeFileSync(join(dir, ".bot.json"), JSON.stringify({ cc: { baseUrl: "http://gw:1/a", viewCache: true } }));
    assert.equal(ccProxyFor(dir, {})!.viewCache, true);
    writeFileSync(join(dir, ".bot.json"), JSON.stringify({ cc: { baseUrl: "http://gw:1/a", viewCache: false } }));
    assert.equal(ccProxyFor(dir, { DINOBOT_CC_VIEW_CACHE: "1" })!.viewCache, undefined);
  });
});

describe("the launcher", () => {
  it("points a bot that asks for the view cache at the shim, and at its proxy when the shim is down", async () => {
    const routes: string[] = [];
    let up = true;
    const launcher = new CcLauncher({
      herdrEnv: () => ({ PATH: "/usr/bin:/bin" }),
      script: "/x/start-bot.sh",
      run: async (bin) => ({ code: bin === "herdr" ? 1 : 0, stdout: "", stderr: "" }),
      viewCache: { route: async (u) => (routes.push(u), up ? "http://127.0.0.1:9/vc/s/u" : null) },
    });
    const fakeClaude = join(TMP, "claude-bin");
    mkdirSync(fakeClaude, { recursive: true });
    writeFileSync(join(fakeClaude, "claude"), "");
    const env = { DINOBOT_CLAUDE_BIN: join(fakeClaude, "claude") };
    const bot = join(TMP, "lbot");
    const state = join(TMP, "lstate");
    mkdirSync(bot, { recursive: true });
    const sh = () => readFileSync(join(state, "env.sh"), "utf8");
    writeFileSync(join(bot, ".bot.json"), JSON.stringify({ cc: { baseUrl: "http://gw:8080/team" } }));
    await launcher.ensure("ada", { cwd: bot, stateDir: state, env });
    assert.match(sh(), /^export ANTHROPIC_BASE_URL='http:\/\/gw:8080\/team'$/m, "off by default");
    assert.deepEqual(routes, []);
    writeFileSync(join(bot, ".bot.json"), JSON.stringify({ cc: { baseUrl: "http://gw:8080/team", viewCache: true } }));
    await launcher.ensure("ada", { cwd: bot, stateDir: state, env });
    assert.match(sh(), /^export ANTHROPIC_BASE_URL='http:\/\/127\.0\.0\.1:9\/vc\/s\/u'$/m);
    assert.deepEqual(routes, ["http://gw:8080/team"]);
    up = false;
    const notes: string[] = [];
    await launcher.ensure("ada", { cwd: bot, stateDir: state, env, note: (n) => notes.push(n) });
    assert.match(sh(), /^export ANTHROPIC_BASE_URL='http:\/\/gw:8080\/team'$/m);
    assert.match(notes.join("\n"), /view cache shim unavailable/);
  });
});

describe("the shim", () => {
  const seen: Array<{ url: string; body: string; headers: Record<string, unknown> }> = [];
  let upstream: Server;
  let upUrl = "";
  // The upstream answers (and records) only its own random path: anything else on the host that finds the
  // reused loopback port gets 404 and is not in `seen`. Requests are looked up by URL, not arrival order.
  const team = `/team-${randomBytes(8).toString("hex")}`;
  const one = (url: string) => {
    const hits = seen.filter((s) => s.url === `${team}${url}`);
    assert.equal(hits.length, 1, `one upstream request for ${url}`);
    return hits[0]!;
  };
  const shims: ViewCacheShim[] = [];
  after(() => {
    upstream?.close();
    for (const s of shims) s.close();
  });
  const start = async () => {
    upstream = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (!req.url?.startsWith(`${team}/`)) {
          res.writeHead(404);
          return res.end();
        }
        seen.push({ url: req.url ?? "", body, headers: req.headers });
        if (req.url?.includes("/fail")) {
          res.writeHead(529, { "content-type": "application/json" });
          return res.end('{"type":"error","error":{"type":"overloaded_error"}}');
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("event: message_start\ndata: {}\n\n");
        setImmediate(() => res.end("event: message_stop\ndata: {}\n\n"));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    upUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}${team}`;
  };
  const shimAt = (dir: string) => {
    const s = new ViewCacheShim({ stateDir: dir });
    shims.push(s);
    return s;
  };

  it("marks a turn on its way up, streams the answer back, keeps the path and headers", async () => {
    await start();
    const shim = shimAt(join(TMP, "s1"));
    const base = (await shim.route(upUrl))!;
    assert.match(base, /^http:\/\/127\.0\.0\.1:\d+\/vc\//);
    const res = await fetch(`${base}/v1/messages?beta=true`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer proxy", "anthropic-beta": "x" },
      body: JSON.stringify(ccTurn(view(9))),
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "event: message_start\ndata: {}\n\nevent: message_stop\ndata: {}\n\n");
    const got = one("/v1/messages?beta=true");
    assert.equal(got.headers.authorization, "Bearer proxy");
    assert.equal(got.headers["anthropic-beta"], "x");
    const sent = JSON.parse(got.body) as Payload;
    assert.equal((sent.messages[0]!.content as Block[]).length, 3);
    assert.equal(marks(sent), 4);
  });
  it("passes other calls and API errors through unchanged", async () => {
    const shim = shimAt(join(TMP, "s2"));
    const base = (await shim.route(upUrl))!;
    const body = JSON.stringify(ccTurn(view(9)));
    await fetch(`${base}/v1/messages/count_tokens`, { method: "POST", headers: { "content-type": "application/json" }, body });
    assert.equal(one("/v1/messages/count_tokens").body, body);
    const res = await fetch(`${base}/fail/v1/messages`, { method: "POST", body: "{" });
    assert.equal(res.status, 529);
    assert.equal(one("/fail/v1/messages").body, "{");
    assert.match(await res.text(), /overloaded_error/);
  });
  it("refuses a route it did not hand out, and says 502 when the proxy is down", async () => {
    const shim = shimAt(join(TMP, "s3"));
    const base = (await shim.route(upUrl))!;
    const forged = base.replace(/\/vc\/[^/]+\//, "/vc/AAAAAAAAAAAAAAAAAAAAAA/");
    assert.equal((await fetch(`${forged}/v1/messages`, { method: "POST", body: "{}" })).status, 404);
    const down = (await shim.route("http://127.0.0.1:1"))!;
    const res = await fetch(`${down}/v1/messages`, { method: "POST", body: "{}" });
    assert.equal(res.status, 502);
    assert.equal(((await res.json()) as { type: string }).type, "error");
  });
  it("streams a body over its limit up unchanged instead of holding it, and logs why it is not marked", async () => {
    const dir = join(TMP, "s5");
    const shim = new ViewCacheShim({ stateDir: dir, maxBody: 4096 });
    shims.push(shim);
    const base = (await shim.route(upUrl))!;
    const body = JSON.stringify(ccTurn(view(9) + "x".repeat(300_000)));
    const res = await fetch(`${base}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body });
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(seen.at(-1)!.body, body);
    assert.equal(seen.at(-1)!.headers["content-length"], String(Buffer.byteLength(body)));
    const lines = readFileSync(join(dir, "view-cache.jsonl"), "utf8").trim().split("\n");
    assert.match(JSON.parse(lines.at(-1)!).why, /^body over 4096 bytes$/);
    // Chunked (no content-length): still passes through whole.
    const parts = [body.slice(0, 100_000), body.slice(100_000)];
    const stream = new ReadableStream({
      pull(c) {
        const p = parts.shift();
        if (p === undefined) c.close();
        else c.enqueue(new TextEncoder().encode(p));
      },
    });
    const res2 = await fetch(`${base}/v1/messages/count_tokens`, { method: "POST", body: stream, duplex: "half" } as unknown as RequestInit);
    assert.equal(res2.status, 200);
    await res2.text();
    assert.equal(seen.at(-1)!.body, body);
  });
  it("a new daemon keeps the port and the routes it handed out", async () => {
    const dir = join(TMP, "s4");
    const a = shimAt(dir);
    const url = (await a.route(upUrl))!;
    a.close();
    const b = shimAt(dir);
    assert.equal(await b.route(upUrl), url);
    const res = await fetch(`${url}/v1/messages`, { method: "POST", body: JSON.stringify(ccTurn(view(5))) });
    assert.equal(res.status, 200);
    await res.text();
  });
});
