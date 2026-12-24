/**
 * A summary asked for before the account's model list has loaded (a daemon just restarted: the engine opens, and its
 * pending summaries start, before the provider read the list) waits for the list and then picks its model. It never
 * sends a guessed name. Live, 22 Dec: `--model claude-sonnet-5-6-medium ... is not recognized`, then 5 minutes and 12
 * summaries on Gemini. Only the summary waits, for a limited time; opening a bot and its turns do not.
 */
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { AgyHost, type AgyEngineOptions } from "../server/agy/engine";
import { parseAgyModels, type AgyModel } from "../server/agy/cli";
import { createAgyProvider } from "../server/agy/provider";
import { acpSession } from "../server/engine/acp/session";
import { CodexHost, type CodexEngineOptions } from "../server/codex/engine";
import { parseCodexModels, type CodexModel } from "../server/codex/models";
import { createCodexSession } from "../server/codex/session";
import { FakeAgent, TEST_TIMEOUTS } from "./acp-fake-agent";
import { FakeCodexServer } from "./codex-fake-server";

const TMP = join(import.meta.dirname, "..", ".test-tmp-sml");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const cleanup: Array<() => Promise<unknown>> = [];
after(async () => {
  for (const c of cleanup.reverse()) await c().catch(() => {});
  rmSync(TMP, { recursive: true, force: true });
});
let seq = 0;

const AGY_LIST = [
  "gemini-4-neon-medium\tGemini Neon (Medium)",
  "gemini-4-hydrogen-low\tGemini Hydrogen (Low)",
  "claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)",
  "claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)",
].join("\n");
const SONNET_56 = { compactor: { provider: "anthropic", model: "claude-sonnet-5-6", thinking: "medium" } };
const source = "a long message that needs a summary ".repeat(20);
const input = { context: "<chat></chat>", source, merge: false };
const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
async function until(ok: () => boolean, what: string) {
  for (let i = 0; i < 1000; i++) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`never: ${what}`);
}

/** A model list that loads when the test says so, as the provider's shared cache gives it. */
function slowList<T>() {
  let list: T[] | null = null;
  let done!: (l: T[]) => void;
  const pending = new Promise<T[]>((r) => (done = r));
  const s = {
    asked: 0,
    catalogue: () => list,
    models: () => (s.asked++, pending),
    /** Loaded; [] is a list that could not be read (the cache's answer to a failure). */
    load(l: T[]) {
      if (l.length) list = l;
      done(l);
    },
  };
  return s;
}

describe("an Antigravity summary before the model list has loaded", () => {
  async function engine(config: Record<string, unknown>, extra: AgyEngineOptions) {
    const agent = await new FakeAgent().listen();
    cleanup.push(() => agent.close());
    const root = join(TMP, `a${++seq}`);
    const profile = join(root, "p");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "config.json"), JSON.stringify(config));
    const host = new AgyHost(join(root, "agy"));
    cleanup.push(() => host.close());
    const prints: Array<string | undefined> = [];
    const pis: string[] = [];
    const e = await host.engine("kit", profile, {
      env: { ...process.env, DINOBOT_USER: "Owner", DINOBOT_AGY_ASK_PERMISSIONS: "" },
      acp: (o) => acpSession({ ...o, ...agent.sessionOptions(), timeouts: TEST_TIMEOUTS }),
      claudeInstalled: () => false,
      hostRunner: () => "pi",
      hostCompactor: () => null,
      pi: async (req) => (pis.push(req.model), { text: "pi summary", model: req.model }),
      print: async (o) => (prints.push(o.model), { text: "agy summary", result: { status: "SUCCESS", response: "agy summary" } }),
      ...extra,
    });
    e.setRun({ model: "gemini-4-neon", effort: "medium" });
    return { e, agent, prints, pis, profile, summarise: (signal = new AbortController().signal) => e.compress(input, signal) };
  }

  it("Claude: nothing is sent until the list is there, then the Sonnet it lists", async () => {
    const list = slowList<AgyModel>();
    const b = await engine(SONNET_56, list);
    const all = [b.summarise(), b.summarise(), b.summarise()];
    await until(() => list.asked > 0 || b.prints.length > 0, "the list asked for");
    assert.deepEqual(b.prints, []);
    list.load(parseAgyModels(AGY_LIST));
    await Promise.all(all);
    assert.deepEqual(b.prints, Array(3).fill("claude-sonnet-5-5-medium"));
    assert.deepEqual(lines(join(b.profile, "compactor-runner.jsonl")), []);
    const asked = list.asked;
    await b.summarise();
    assert.equal(list.asked, asked, "a loaded list is only looked at");
  });

  it("Gemini: waits too, then Hydrogen low, not the chat's model", async () => {
    const list = slowList<AgyModel>();
    const b = await engine({}, list);
    const one = b.summarise();
    await until(() => list.asked > 0 || b.prints.length > 0, "the list asked for");
    assert.deepEqual(b.prints, []);
    list.load(parseAgyModels(AGY_LIST));
    await one;
    assert.deepEqual(b.prints, ["gemini-4-hydrogen-low"]);
  });

  it("the list cannot be read: no Claude name is sent, the log says why, the chat's model runs it, never pi", async () => {
    const list = slowList<AgyModel>();
    const b = await engine(SONNET_56, list);
    list.load([]);
    assert.equal(await b.summarise(), "agy summary");
    assert.deepEqual(b.prints, ["gemini-4-neon"]);
    assert.deepEqual(b.pis, []);
    const [log] = lines(join(b.profile, "compactor-runner.jsonl"));
    assert.deepEqual([log.runner, log.model, log.fallback], ["claude", "claude-sonnet-5-6", "engine"]);
    assert.match(log.error, /model list could not be read/);
  });

  it("the list never comes: the wait ends at its limit, once for the summary and its fallback", async () => {
    const list = slowList<AgyModel>();
    const b = await engine(SONNET_56, { ...list, models: list.models, modelsWaitMs: 50 });
    await b.summarise();
    assert.deepEqual(b.prints, ["gemini-4-neon"]);
    assert.equal(list.asked, 1, "the fallback does not wait again");
    assert.match(lines(join(b.profile, "compactor-runner.jsonl"))[0].error, /model list could not be read/);
  });

  it("a stopped summary stops waiting, and runs nowhere", async () => {
    const list = slowList<AgyModel>();
    const b = await engine(SONNET_56, list);
    const stop = new AbortController();
    const one = b.summarise(stop.signal);
    await until(() => list.asked > 0 || b.prints.length > 0, "the list asked for");
    stop.abort();
    await assert.rejects(one);
    assert.deepEqual(b.prints, []);
    assert.deepEqual(lines(join(b.profile, "compactor-runner.jsonl")), []);
  });

  it("opening the bot and starting a turn ask for no list", async () => {
    const list = slowList<AgyModel>();
    const b = await engine(SONNET_56, list);
    b.e.resume();
    void b.e.session.send({ id: "m1", parts: [{ type: "text", text: "hello" }] });
    await until(() => b.agent.prompts.length === 1, "the turn's prompt");
    assert.equal(list.asked, 0);
    assert.equal(b.e.compactorStatus().model, "claude-sonnet-5-6", "no list yet: the profile's own name");
    await b.agent.finish();
  });
});

describe("the Antigravity provider gives its engines the shared list", () => {
  it("a bot reopened with summaries pending: one `agy models` for all, and only listed names sent", async () => {
    const root = join(TMP, "pv");
    const bots = join(root, "b");
    const oc = join(root, "o");
    mkdirSync(join(bots, "kit"), { recursive: true });
    writeFileSync(join(bots, "kit", ".optchat-profile"), "kit\n");
    const profile = join(oc, "profiles", "kit");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "config.json"), JSON.stringify(SONNET_56));
    // agy: `models` answers once the gate file is there; `-p` answers on a listed model only, as the real one.
    const bin = join(root, "agy");
    const calls = join(root, "calls");
    const gate = join(root, "gate");
    writeFileSync(join(root, "list"), `${AGY_LIST}\n`);
    writeFileSync(
      bin,
      `#!/bin/sh
case "$1" in
  --version) echo 1.5.23 ;;
  models) echo models >> "${calls}"; while [ ! -e "${gate}" ]; do sleep 0.02; done; cat "${root}/list" ;;
  -p) while [ $# -gt 0 ]; do [ "$1" = --model ] && m=$2; shift; done; echo "print $m" >> "${calls}"
      if cut -f1 "${root}/list" | grep -qx -- "$m"; then echo '{"status":"SUCCESS","response":"a summary line"}'; else echo "model $m is not recognized" >&2; exit 1; fi ;;
esac
`,
    );
    chmodSync(bin, 0o755);
    const said = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []);
    // A computer without Claude Code, so that agy writes the Claude summaries.
    const env = { AGY_BIN: bin, DINOBOT_USER: "Owner", PATH: "/usr/bin:/bin", HOME: root };
    const host = new AgyHost(join(root, "ah"));
    cleanup.push(() => host.close());
    // What a restart leaves: messages in the log with no summary yet.
    const before = await host.engine("kit", profile, { env: { ...process.env, ...env }, print: () => new Promise(() => {}), catalogue: () => parseAgyModels(AGY_LIST) });
    for (let i = 0; i < 3; i++) before.memory.append("user", `message ${i} ${source}`);
    await host.close("kit");

    const provider = createAgyProvider({ host, botsRoot: bots, optchatHome: oc });
    const conn = await provider.connect({ versions: [1], capabilities: ["prompt.message", "session.persistence"] });
    cleanup.push(() => conn.close());
    void conn.send({ type: "session.open", requestId: "r1", sessionId: "s1", history: "skip", config: { cwd: join(bots, "kit"), env, mcpServers: {}, settings: {}, persist: true } } as never);
    await until(() => said().length > 0, "agy called");
    await until(() => (host.engines.get("kit")?.memory.pending ?? 0) > 0, "a pending summary");
    writeFileSync(gate, "");
    await until(() => said().some((l) => l.startsWith("print")) && !host.engines.get("kit")!.memory.pending, "the summaries");
    assert.deepEqual(said().filter((l) => l === "models"), ["models"]);
    assert.deepEqual([...new Set(said().filter((l) => l.startsWith("print")))], ["print claude-sonnet-5-5-medium"]);
    assert.deepEqual(lines(join(profile, "compactor-runner.jsonl")), []);
  });
});

describe("a Codex summary before the model list has loaded", () => {
  it("waits for the list, then Codex's summary model at low, not the chat's model; unreadable: the chat's model", async () => {
    const model = (id: string, efforts: string[]) => ({ id, model: id, displayName: id, supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort })) });
    const listed = parseCodexModels([model("gpt-6.3-astra", ["medium", "high"]), model("gpt-6-luna", ["low", "medium"])]);
    const open = async (extra: CodexEngineOptions) => {
      const server = new FakeCodexServer();
      const root = join(TMP, `c${++seq}`);
      const profile = join(root, "p");
      mkdirSync(profile, { recursive: true });
      writeFileSync(join(profile, "config.json"), "{}");
      const host = new CodexHost(join(root, "state"));
      cleanup.push(() => host.close());
      const ran: Array<[string | undefined, string | undefined]> = [];
      const e = await host.engine("kit", profile, {
        env: { ...process.env, DINOBOT_USER: "Owner" },
        codex: (o) => createCodexSession({ ...o, connect: server.connect, interruptTimeoutMs: 500 }),
        complete: async (o) => (ran.push([o.model, o.effort]), { text: "codex summary" }),
        ...extra,
      });
      e.setRun({ model: "gpt-6.3-astra", effort: "high" });
      return { ran, summarise: () => e.compress(input, new AbortController().signal) };
    };
    const list = slowList<CodexModel>();
    const b = await open(list);
    const one = b.summarise();
    await until(() => list.asked > 0 || b.ran.length > 0, "the list asked for");
    assert.deepEqual(b.ran, []);
    list.load(listed);
    await one;
    assert.deepEqual(b.ran, [["gpt-6-luna", "low"]]);

    const none = slowList<CodexModel>();
    none.load([]);
    const c = await open(none);
    await c.summarise();
    assert.deepEqual(c.ran, [["gpt-6.3-astra", undefined]]);
  });
});
