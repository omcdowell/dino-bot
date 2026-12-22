/**
 * A reload of the plugin ends what the old instance started (index.server.ts's clean-up function). The daemon runs an
 * installed plugin in its own process, so nothing ends the engines' processes for it: a `claude` left running holds
 * the bot's chat beside the new instance's (live run, 22 Dec: three were left after one reload).
 *
 * The whole plugin runs here, with the real Claude Agent SDK, on stand-in engine processes (stub-engine.mjs).
 */
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";

const HERE = dirname(fileURLToPath(import.meta.url));
// The daemon goes on without the old instance's clean-up after this long (plugins/runtime.ts SOFT_SHUTDOWN_TIMEOUT_MS).
const DAEMON_WAITS_MS = 2_000;

// Its own home: nothing of this computer's DinoBot, herdr, agy or codex is reached. Short: the profile's lock is a socket.
const TMP = mkdtempSync(join(tmpdir(), "prl-"));
const BIN = join(TMP, "bin");
mkdirSync(BIN);
for (const kind of ["claude", "agy", "codex"]) {
  writeFileSync(join(BIN, kind), `#!/bin/sh\nexec "${process.execPath}" "${join(HERE, "stub-engine.mjs")}" ${kind} "${TMP}" "$@"\n`);
  chmodSync(join(BIN, kind), 0o755);
}
writeFileSync(
  join(BIN, "start-bot.sh"),
  `[ -f "${TMP}/slow" ] && sleep 1\necho '{"plan":{"args":["--settings","'"$CCDIR"'/settings.json"]}}'\n`,
);
const home = join(TMP, "h");
const bots = join(home, "data", "bots");
/** New bots for each test: a message the last one left unanswered is delivered again when its bot opens. */
function newBots() {
  rmSync(bots, { recursive: true, force: true });
  rmSync(join(TMP, "o"), { recursive: true, force: true });
  for (const name of ["ada", "bob"]) {
    mkdirSync(join(bots, name), { recursive: true });
    writeFileSync(join(bots, name, ".optchat-profile"), `${name}\n`);
    mkdirSync(join(TMP, "o", "profiles", name), { recursive: true });
    writeFileSync(join(TMP, "o", "profiles", name, "config.json"), "{}");
  }
}
for (const key of Object.keys(process.env)) if (/^(PASEO|DINOBOT|OPTCHAT|HERDR|ANTHROPIC|CLAUDE|AGY|CODEX|XDG)_/.test(key)) delete process.env[key];
Object.assign(process.env, {
  HOME: TMP,
  PATH: "/usr/bin:/bin",
  DINOBOT_HOME: home,
  PASEO_HOME: join(TMP, "p"),
  PASEO_BOTS_ROOT: bots,
  OPTCHAT_HOME: join(TMP, "o"),
  PASEO_BOTS_CC_DIR: BIN,
  PASEO_BOTS_HERDR: "/bin/false",
  DINOBOT_CLAUDE_BIN: join(BIN, "claude"),
  DINOBOT_CLAUDE_SDK_DIR: resolve(HERE, "../node_modules/@anthropic-ai/claude-agent-sdk"),
  AGY_BIN: join(BIN, "agy"),
  CODEX_BIN: join(BIN, "codex"),
});
// Imported after the environment is set: some of it is read at load.
let contribute: (typeof import("../index.server"))["default"];
before(async () => {
  contribute = (await import("../index.server")).default;
});

const rows = (file: string): any[] => (existsSync(join(TMP, file)) ? readFileSync(join(TMP, file), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const spawns = (kind: string) => rows("spawns.jsonl").filter((s) => s.kind === kind) as { pid: number; child: number | null; resume: string | null }[];
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const running = (kind: string) => spawns(kind).filter((s) => alive(s.pid)).map((s) => s.pid);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 10_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(10);
  }
}
const mode = (m: { stubborn?: boolean; mute?: boolean; child?: boolean }) => writeFileSync(join(TMP, "mode.json"), JSON.stringify(m));

type Provider = { id: string; connect(o: unknown): Promise<{ send(m: unknown): Promise<void>; onEvent(l: (e: ProviderEvent) => void): unknown; close(): Promise<void> }> };
const cleanups: Array<() => unknown> = [];
let messages = 0; // the memory keeps the ids: one is never taken twice
/** The plugin as the daemon loads it: its providers, and the clean-up the daemon calls on a reload. */
function load() {
  const providers = new Map<string, Provider>();
  const server = {
    registerProvider: (p: Provider) => void providers.set(p.id, p),
    registerUsageSource() {},
    handle() {},
    on() {},
    before() {},
  };
  const cleanup = contribute(server as never) as () => void | Promise<void>;
  let done: Promise<void> | null = null;
  /** What the daemon does (plugin-process.ts shutdown): waits for the clean-up, for so long at most. */
  const reload = () => (done ??= Promise.race([Promise.resolve(cleanup()), sleep(DAEMON_WAITS_MS)]) as Promise<void>);
  cleanups.push(reload);
  const open = async (provider: string, bot: string) => {
    const conn = await providers.get(provider)!.connect({ versions: [1], capabilities: ["prompt.message", "prompt.steer", "session.persistence"] });
    cleanups.push(() => conn.close().catch(() => {}));
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));
    await conn.send({ type: "session.open", requestId: "r", sessionId: bot, history: "skip", config: { cwd: join(bots, bot), env: { ...process.env }, mcpServers: {}, settings: {}, persist: true } });
    await until(() => events.some((e) => e.type === "session.ready"), `${bot}'s chat: ${JSON.stringify(events).slice(0, 500)}`);
    const say = (text: string) => conn.send({ type: "session.prompt", sessionId: bot, prompt: { clientMessageId: `m${++messages}`, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] } } });
    return { events, say };
  };
  return { reload, open };
}
/** A bot's chat on Claude Code, a message taken: it is in its turn. */
async function busy(p: ReturnType<typeof load>, bot: string) {
  const before = rows("taken.jsonl").length;
  const chat = await p.open("optchat-cc", bot);
  await chat.say("hello");
  await until(() => rows("taken.jsonl").length > before, `${bot}'s message`);
  return chat;
}

beforeEach(() => {
  newBots();
  rmSync(join(TMP, "spawns.jsonl"), { force: true });
  rmSync(join(TMP, "taken.jsonl"), { force: true });
  rmSync(join(TMP, "slow"), { force: true });
  mode({});
});
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  for (const s of rows("spawns.jsonl")) for (const pid of [s.pid, s.child]) if (pid && alive(pid)) process.kill(pid, "SIGKILL");
});
after(() => rmSync(TMP, { recursive: true, force: true }));

describe("plugin reload: Claude Code", () => {
  it("the clean-up ends every bot's claude before the new instance starts, and the bot resumes on one", async () => {
    const old = load();
    await busy(old, "ada");
    await busy(old, "bob");
    assert.equal(running("claude").length, 2);

    await old.reload();
    assert.deepEqual(running("claude"), [], "a claude of the old instance still runs after the clean-up");

    const next = load();
    const chat = await next.open("optchat-cc", "ada");
    await chat.say("again");
    await until(() => rows("taken.jsonl").some((t) => t.text.includes("again")), "the next message");
    assert.equal(running("claude").length, 1);
    assert.ok(spawns("claude").at(-1)!.resume, "the new instance resumes the bot's session");
  });

  it("a claude that ignores the end of its input and SIGTERM is killed within the time the daemon waits", async () => {
    mode({ stubborn: true });
    const old = load();
    await busy(old, "ada");
    await busy(old, "bob");
    await old.reload(); // goes on after DAEMON_WAITS_MS, as the daemon does
    assert.deepEqual(running("claude"), []);
  });

  it("a command the bot left running in the background ends too, as on a daemon restart", async () => {
    mode({ child: true });
    const old = load();
    await busy(old, "ada");
    const { child } = spawns("claude")[0]!;
    assert.ok(child && alive(child));
    await old.reload();
    assert.equal(alive(child), false, "the background command outlived the reload");
  });

  it("a claude still being started never starts, and a message after the clean-up starts none", async () => {
    writeFileSync(join(TMP, "slow"), "");
    const old = load();
    const chat = await old.open("optchat-cc", "ada");
    await sleep(200); // in start-bot.sh
    await old.reload();
    await chat.say("late").catch(() => {});
    await sleep(1500);
    assert.equal(spawns("claude").length, 0);
    // Nor does the late message keep the bot's memory from the next instance.
    rmSync(join(TMP, "slow"));
    await busy(load(), "ada");
    assert.equal(running("claude").length, 1);
  });
});

for (const [provider, kind] of [["optchat-agy", "agy"], ["optchat-codex", "codex"]] as const)
  describe(`plugin reload: ${kind}`, () => {
    for (const [what, m] of [["in its turn", {}], ["that ignores SIGTERM", { stubborn: true }], ["that is still starting", { mute: true }], ["that is still starting and ignores SIGTERM", { mute: true, stubborn: true }]] as const)
      it(`the clean-up ends ${kind === "agy" ? "an agy" : "a codex"} ${what}`, async () => {
        const old = load();
        const chats = [await old.open(provider, "ada"), await old.open(provider, "bob")];
        await until(() => !running(kind).length, "the model lists read");
        mode(m);
        const before = spawns(kind).length;
        for (const chat of chats) await chat.say("hello");
        await until(() => spawns(kind).length === before + 2, `both bots' ${kind}`);
        assert.equal(running(kind).length, 2);
        if (!("mute" in m)) await until(() => rows("taken.jsonl").length === 2, "both messages");
        await old.reload();
        assert.deepEqual(running(kind), []);
      });
  });
