/**
 * One machine-wide default for summaries: "the newest Sonnet, on Claude Code" (LS1). A profile that names no compactor
 * follows the host's setting; `anthropic/claude-sonnet` is run as the newest exact version, on every engine.
 *   npx tsx --test test/newest-sonnet.test.ts
 */
import { strict as assert } from "node:assert";
import { request } from "node:http";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { NEWEST_SONNET } from "pi-optchat/api";
import { AgyHost } from "../server/agy/engine";
import type { ClaudeCompleteRequest } from "../server/cc/claude-complete";
import { ClaudeHelper } from "../server/cc/claude-helper";
import { CcEngine, type CcJob } from "../server/cc/engine";
import { LatestSonnet, useLatestSonnet, type SonnetSource } from "../server/cc/latest-sonnet";
import { CodexHost } from "../server/codex/engine";
import { SONNET_COMPACTOR } from "../shared/compactor";

const TMP = join(import.meta.dirname, "..", ".test-tmp-ns"); // short: profile sockets live in here
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const cleanup: Array<() => Promise<unknown> | void> = [];
after(async () => {
  for (const c of cleanup.reverse()) await c();
  useLatestSonnet(null);
  rmSync(TMP, { recursive: true, force: true });
});
let seq = 0;
const usage = { input_tokens: 1000, output_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const source = "[1] a line about the user's lunch: soup\n[2] another line about the walk after it";
const summary = { context: "<chat></chat>", source, merge: false };
const HOST = { provider: "anthropic", model: NEWEST_SONNET, thinking: "medium" as const };
const GPT = { provider: "openai-codex", model: "gpt-6.1-sol", thinking: "low" as const };
const sonnets = (...ids: string[]): SonnetSource => ({ candidates: async () => ids, shown: () => ids[0]! });
const day = (n: number) => `2026-0${n}-01T00:00:00Z`;
const LIST = [
  { id: "claude-opus-5-6", line: "opus", created_at: day(9) },
  { id: "claude-sonnet-5-5", line: "sonnet", created_at: day(6) },
  { id: "claude-sonnet-5-7", line: "sonnet", created_at: day(9) },
  { id: "claude-sonnet-6-0-preview", line: "sonnet", created_at: day(9) },
  { id: "claude-sonnet-5", line: "sonnet", created_at: day(2) },
  { id: "claude-sonnet-5-6", line: "sonnet", created_at: day(8) },
];

function profile(config: unknown) {
  const dir = join(TMP, `p${++seq}`);
  mkdirSync(join(dir, "pi"), { recursive: true });
  const cost = (input: number) => ({ input, output: 10, cacheRead: 0, cacheWrite: 0 });
  const models = [{ id: "claude-sonnet-5-6", cost: cost(1) }, { id: "claude-sonnet-5-7", cost: cost(3) }];
  writeFileSync(join(dir, "pi", "models-store.json"), JSON.stringify({ anthropic: { models } }));
  if (config !== undefined) writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  return dir;
}
/** The one-shot Claude Code call: knows `known`, `sonnet` is `alias`. */
function claudeCode(known: string[], alias = "claude-sonnet-5-5") {
  const asked: Array<[string, string | undefined]> = [];
  const complete = async (req: ClaudeCompleteRequest) => {
    asked.push([req.model, req.effort]);
    const ran = req.model === "sonnet" ? alias : known.includes(req.model) ? req.model : null;
    if (!ran) throw new Error(`There's an issue with the selected model (${req.model}). It may not exist or you may not have access to it.`);
    return { text: "claude summary", usage, costUsd: 0.002, model: ran };
  };
  return { asked, complete };
}

describe("the newest Sonnet's exact id", () => {
  const env = { DINOBOT_CC_BASE_URL: "http://proxy.test" };
  const never = async () => [];

  it("comes from the API's list, newest first, never a preview or another family; read once an hour", async () => {
    let now = 1e12;
    let reads = 0;
    const s = new LatestSonnet({ now: () => now, claudeCode: never, api: async () => (reads++, LIST) });
    assert.deepEqual(await Promise.all([s.candidates("", env), s.candidates("", env)]).then((r) => r[0]), ["claude-sonnet-5-7", "claude-sonnet-5-6", "claude-sonnet-5-5"]);
    assert.equal(s.shown("", env), "claude-sonnet-5-7");
    assert.equal(reads, 1);
    now += 61 * 60_000;
    assert.equal((await s.candidates("", env))[0], "claude-sonnet-5-7", "a known list is used while it is read again");
    assert.equal(reads, 2);
  });

  it("no list: the last one known, also in the next daemon; then what Claude Code names; then the built-in", async () => {
    let now = 1e12;
    const file = join(TMP, "lists.json");
    const down = async () => Promise.reject(new Error("HTTP 502"));
    const secret = { DINOBOT_CC_BASE_URL: "http://proxy.test", DINOBOT_CC_AUTH_TOKEN: "secret-token" };
    await new LatestSonnet({ file, now: () => now, claudeCode: never, api: async () => LIST }).candidates("", secret);
    const saved = readFileSync(file, "utf8");
    assert.ok(!/secret-token|proxy\.test/.test(saved), saved);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    now += 2 * 60 * 60_000;
    const warned: string[] = [];
    const next = new LatestSonnet({ file, now: () => now, claudeCode: never, api: down, warn: (w) => warned.push(w) });
    assert.equal((await next.candidates("", env))[0], "claude-sonnet-5-7");
    const fresh = new LatestSonnet({ now: () => now, claudeCode: async () => [{ id: "sonnet" }, { id: "claude-sonnet-5-8" }, { id: "claude-opus-5-6" }], api: down });
    assert.deepEqual(await fresh.candidates("", env), ["claude-sonnet-5-8"]);
    const nothing = new LatestSonnet({ now: () => now, claudeCode: down, api: down });
    assert.deepEqual(await nothing.candidates("", env), ["claude-sonnet-5-6"]);
  });

  it("a list that could not be read is asked for again after 5 minutes", async () => {
    let now = 1e12;
    let up = false;
    const s = new LatestSonnet({ now: () => now, claudeCode: never, api: async () => (up ? LIST : Promise.reject(new Error("down"))) });
    assert.deepEqual(await s.candidates("", env), ["claude-sonnet-5-6"]);
    up = true;
    assert.deepEqual(await s.candidates("", env), ["claude-sonnet-5-6"]);
    now += 6 * 60_000;
    assert.equal((await s.candidates("", env))[0], "claude-sonnet-5-7");
  });

  it("the shared code's name for it is pi-optchat's", () => assert.deepEqual({ ...SONNET_COMPACTOR }, HOST));
});

describe("a profile that names no compactor follows the host's setting, on Claude Code", () => {
  const known = ["claude-sonnet-5-6", "claude-sonnet-5-7"];

  async function inSession(config: unknown, o: { host?: typeof HOST | typeof GPT | null; ids?: string[]; known?: string[]; alias?: string } = {}) {
    const dir = profile(config);
    const e = await CcEngine.open(`x${seq}`, dir, {
      env: { PI_CODING_AGENT_DIR: join(dir, "pi") },
      hostCompactor: () => (o.host === undefined ? HOST : o.host),
      sonnets: sonnets(...(o.ids ?? ["claude-sonnet-5-7", "claude-sonnet-5-6"])),
      warn: () => {},
    });
    cleanup.push(() => e.close());
    const asked: Array<[string, string | undefined]> = [];
    const costs: Array<number | null> = [];
    e.onEvent((x) => void (x.type === "extra-usage" && costs.push(x.costUsd)));
    const timer = setInterval(() => {
      for (const j of e.takeJobs(4) as CcJob[]) {
        asked.push([j.model, j.effort]);
        const ran = j.model === "sonnet" ? (o.alias ?? "claude-sonnet-5-5") : (o.known ?? known).includes(j.model) ? j.model : null;
        e.jobAnswer(ran ? { id: j.id, text: "short", usage, model: ran } : { id: j.id, error: "api-error model_not_found", status: 404 });
      }
    }, 5);
    cleanup.push(() => clearInterval(timer));
    return { e, asked, costs, summarise: () => e.compress(summary, new AbortController().signal) };
  }

  it("Claude Code: in the bot's own session, as the newest exact id; status and price are that model's", async () => {
    for (const config of [undefined, {}, { subagent: GPT, setup: true }]) {
      const b = await inSession(config);
      assert.equal(await b.summarise(), "short");
      assert.deepEqual(b.asked, [["claude-sonnet-5-7", "medium"]]);
      const s = b.e.compactorStatus();
      assert.deepEqual([s.runner, s.model], ["in-session", "claude-sonnet-5-7"]);
      assert.deepEqual(b.costs, [0.013]);
    }
  });

  it("Claude Code: listed but refused, the Sonnet before it (the refused one rests); none left, the alias", async () => {
    const b = await inSession({}, { known: ["claude-sonnet-5-6"] });
    assert.equal(await b.summarise(), "short");
    assert.equal(await b.summarise(), "short");
    assert.deepEqual(b.asked.map(([m]) => m), ["claude-sonnet-5-7", "claude-sonnet-5-6", "claude-sonnet-5-6"]);
    assert.equal(b.e.compactorStatus().model, "claude-sonnet-5-6");
    const none = await inSession({}, { known: [] });
    assert.equal(await none.summarise(), "short");
    assert.deepEqual(none.asked.map(([m]) => m), ["claude-sonnet-5-7", "claude-sonnet-5-6", "sonnet"]);
  });

  it("a bot's own choice stays", async () => {
    const b = await inSession({ compactor: { provider: "anthropic", model: "claude-sonnet-5-6", thinking: "high" } });
    await b.summarise();
    assert.deepEqual(b.asked, [["claude-sonnet-5-6", "high"]]);
  });

  async function codex(config: unknown, host: typeof HOST | typeof GPT | null, known_ = known) {
    const dir = profile(config);
    const h = new CodexHost(join(dir, "state"));
    cleanup.push(() => h.close());
    const cc = claudeCode(known_);
    const own: string[] = [];
    useLatestSonnet(sonnets("claude-sonnet-5-7", "claude-sonnet-5-6"));
    const e = await h.engine("kit", dir, {
      env: { ...process.env, DINOBOT_USER: "Owner" },
      hostCompactor: () => host,
      complete: async () => (own.push("codex"), { text: "codex summary" }),
      claudeComplete: cc.complete,
      warn: () => {},
    });
    return { e, asked: cc.asked, own, text: await e.compress(summary, new AbortController().signal) };
  }

  it("Codex: one Claude Code call on the newest exact id; the Sonnet before it when it is refused", async () => {
    const b = await codex({}, HOST);
    assert.deepEqual([b.text, b.asked, b.own], ["claude summary", [["claude-sonnet-5-7", "medium"]], []]);
    assert.equal(b.e.compactorStatus().model, "claude-sonnet-5-7 (Claude Code)");
    const back = await codex({}, HOST, ["claude-sonnet-5-6"]);
    assert.deepEqual([back.text, back.asked.map(([m]) => m), back.own], ["claude summary", ["claude-sonnet-5-7", "claude-sonnet-5-6"], []]);
  });

  it("Codex: nobody is moved to Claude: another host model, none, or setup's older copy keeps Codex's own", async () => {
    for (const [config, host] of [[{}, GPT], [{}, null], [{ compactor: { ...HOST, model: "claude-sonnet-5-6" }, setup: true }, HOST]] as const) {
      const b = await codex(config, host);
      assert.deepEqual([b.text, b.asked, b.own], ["codex summary", [], ["codex"]]);
    }
  });

  it("Antigravity: the same; its own newest Sonnet when Claude Code is not there", async () => {
    const LEVELS = ["low", "medium", "high"].map((id) => ({ id, label: id }));
    const catalogue = [
      { id: "gemini-4-hydrogen", label: "H", levels: LEVELS, defaultLevel: "medium" },
      { id: "claude-sonnet-5", label: "S", levels: LEVELS, defaultLevel: "medium" },
      { id: "claude-sonnet-5-5", label: "S", levels: LEVELS, defaultLevel: "medium" },
    ];
    for (const installed of [true, false]) {
      const dir = profile({});
      const h = new AgyHost(join(dir, "state"));
      cleanup.push(() => h.close());
      const cc = claudeCode(known);
      const agy: Array<string | undefined> = [];
      useLatestSonnet(sonnets("claude-sonnet-5-7"));
      const e = await h.engine("kit", dir, {
        env: { ...process.env, DINOBOT_USER: "Owner" },
        hostCompactor: () => HOST,
        catalogue: () => catalogue,
        print: async (o: { model?: string }) => (agy.push(o.model), { text: "agy summary", result: { status: "SUCCESS", response: "agy summary", usage: { input_tokens: 10, output_tokens: 2 } } }),
        claudeComplete: cc.complete,
        claudeInstalled: () => installed,
        warn: () => {},
      } as never);
      const text = await e.compress(summary, new AbortController().signal);
      if (installed) assert.deepEqual([text, cc.asked, agy], ["claude summary", [["claude-sonnet-5-7", "medium"]], []]);
      else assert.deepEqual([text, cc.asked, agy], ["agy summary", [], ["claude-sonnet-5-5-medium"]]);
    }
  });

  it("pi: what pi-optchat asks the daemon for (its own test has the profile side) runs as the newest exact id", async () => {
    const root = join(TMP, "r");
    const cwd = join(root, "kit");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, ".optchat-profile"), "kit\n");
    const cc = claudeCode(known);
    useLatestSonnet(sonnets("claude-sonnet-5-7"));
    const helper = new ClaudeHelper({ botsRoot: root, optchatHome: join(TMP, "o"), env: () => ({}), complete: cc.complete });
    cleanup.push(() => helper.close());
    await helper.ready;
    const answer = await new Promise<{ text?: string; model?: string }>((done, no) => {
      const req = request({ socketPath: helper.path!, path: "/complete", method: "POST" }, (res) => {
        let body = "";
        res.on("data", (d) => (body += d)).on("end", () => done(JSON.parse(body)));
      });
      req.on("error", no);
      req.end(JSON.stringify({ cwd, model: NEWEST_SONNET, thinking: "medium", system: "S", prompt: [{ text: "P" }] }));
    });
    assert.deepEqual([answer.text, answer.model, cc.asked], ["claude summary", "claude-sonnet-5-7", [["claude-sonnet-5-7", "medium"]]]);
  });
});

describe("a plugin reload", () => {
  it("ends a Claude Code being asked for its models, and asks none after", async () => {
    let asked = 0;
    const latest = new LatestSonnet({
      api: async () => {
        throw new Error("offline");
      },
      claudeCode: (_dir, _env, signal) => (asked++, new Promise((_, no) => signal.addEventListener("abort", () => no(new Error("stopped"))))),
    });
    const first = latest.candidates(undefined, {});
    while (!asked) await new Promise((r) => setImmediate(r));
    await latest.close();
    assert.deepEqual(await first, ["claude-sonnet-5-6"]);
    await latest.candidates(undefined, {});
    assert.equal(asked, 1);
  });
});
