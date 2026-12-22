/**
 * The turn context under the engine contract (server/engine/turn-context.ts, caps.turnContext): every engine's first
 * turn after a completed exchange carries that exchange, the same requests and the same answer, whichever engine had
 * it and across a restart of the host. And every engine's turn has the profile's standing instructions.
 *
 * One bench per engine in shared/engines.ts, each running the engine's real prompt path on one shared profile:
 *   pi           real Pi with pi-optchat and a scripted model, in a child process (pi-optchat test/pi-turn.ts);
 *   claude-code  the real view mod (claude-code/view) over the real memory host (CcEngine), as both runtimes run it:
 *                a new session's first prompt, then the turn-end compaction;
 *   antigravity  the real AgyEngine over a fake `agy acp` (each turn a fresh agy session).
 * Every bench's turn is a new engine session (a restart, or a switch to that engine), as in the field: Claude Code's
 * sessions and agy's are new on every start, pi's here too. An engine added to the table without a bench fails here.
 */
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { ENGINES } from "../shared/engines";
import { CcEngine } from "../server/cc/engine";
import { AgyHost } from "../server/agy/engine";
import { CodexHost } from "../server/codex/engine";
import { createCodexSession } from "../server/codex/session";
import { acpSession } from "../server/engine/acp/session";
import type { PreviousExchange } from "../server/engine/turn-context";
import { FakeAgent, TEST_TIMEOUTS, until } from "./acp-fake-agent";
import { FakeCodexServer } from "./codex-fake-server";

const TMP = join(import.meta.dirname, "..", ".test-tmp-tc");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const cleanup: Array<() => Promise<unknown>> = [];
after(async () => {
  for (const c of cleanup.reverse()) await c().catch(() => {});
  rmSync(TMP, { recursive: true, force: true });
});

const OPTCHAT = join(import.meta.dirname, "..", "..", "..", "optchat");
const INSTRUCTIONS = "Always sign off as the heron.";
/** The engines' HOME: no skills or settings of the machine's user get into the turns. */
const HOME = join(TMP, "u");
mkdirSync(HOME, { recursive: true });
const ENV = { ...process.env, HOME, PI_CODING_AGENT_DIR: join(HOME, "pi"), DINOBOT_USER: "Owner" };

/** What an engine's first model request in a turn carried. */
interface Seen {
  /** The previous exchange the turn was given, as the engine delivered it, read back. */
  previous: PreviousExchange | null;
  /** The whole request as text (system prompt or instructions, view, messages), for the standing instructions. */
  all: string;
}

interface TurnBench {
  /**
   * One turn on a new session of the engine: `message` in, the answer "Answer to: <message>" out and logged. Resolves
   * with what the turn's first model request carried.
   */
  turn(profile: string, message: string): Promise<Seen>;
  /** The engine's own carry-over after its turn (Claude Code: its turn-end compaction), read back. */
  carried?: () => PreviousExchange | null;
}

const answerTo = (m: string) => `Answer to: ${m}`;

/** The exchange from text after the view (turnBlocks, contextText): its <previous_exchange> block. */
function fromText(text: string): PreviousExchange | null {
  const block = /<previous_exchange>\n([\s\S]*?)\n<\/previous_exchange>/.exec(text)?.[1];
  if (!block) return null;
  const requests = [...block.matchAll(/<request>\n([\s\S]*?)\n<\/request>/g)].map((m) => m[1]!);
  const answer = /<answer>\n([\s\S]*?)\n<\/answer>/.exec(block)?.[1] ?? "";
  return { requests, answer };
}

/**
 * The exchange from history messages before the new message (turnMessages, pi's previous messages): the requests,
 * the first after the view, then the answer as the model's.
 */
function fromMessages(messages: Array<{ role: string; text: string }>, joined: boolean): PreviousExchange | null {
  const history = messages.slice(0, -1);
  const a = history.findIndex((m) => m.role === "assistant");
  if (a < 0) return null;
  const users = history.slice(0, a).map((m) => m.text);
  users[0] = users[0]!.slice(users[0]!.indexOf("</chat>") + "</chat>".length).replace(/^\n+/, "");
  return { requests: joined ? users[0]!.split("\n\n") : users, answer: history[a]!.text };
}

function profileDir(name: string) {
  // Short: the profile's socket path must stay under the unix socket limit, even in a deep checkout.
  const dir = join(TMP, "h", "profiles", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ compactorRunner: "in-session" }));
  writeFileSync(join(dir, "AGENTS.md"), `# ${name}\n\n${INSTRUCTIONS}\n`);
  return dir;
}

// ---------------------------------------------------------------------------------------------------------- benches

let mods = 0;
/** Claude Code: the view mod (a fresh module: a new Claude Code session) over the real memory host. */
function ccBench(): TurnBench {
  let carried: PreviousExchange | null = null;
  return {
    carried: () => carried,
    async turn(profile, message) {
      const e = await CcEngine.open("kit", profile, { env: ENV });
      try {
        const hooks = new Map<string, Function>();
        // A copy per session: the loader keeps one instance per file (a query does not make a new one).
        const file = join(TMP, `view-mod-${++mods}.js`);
        copyFileSync(join(import.meta.dirname, "..", "claude-code", "view", "hooks", "register.js"), file);
        const mod = await import(pathToFileURL(file).href);
        mod.register((event: string, fn: Function) => hooks.set(event, fn));
        const $ = {
          env: { get: async (k: string) => (k === "OPTCHAT_ENGINE_FILE" ? "/engine.json" : k === "OPTCHAT_STRIP" ? "1" : "") },
          fs: { read: async () => JSON.stringify({ url: "http://engine/b/kit", token: "t" }), write: async () => {} },
          http: {
            fetch: async (url: string, init: { method: string; body?: string }) => {
              const u = new URL(url.replace("http://engine/b/kit", "http://engine"));
              const r = await e.handle(init.method, u.pathname, u.searchParams, init.body ? JSON.parse(init.body) : undefined);
              return { status: r.status, text: JSON.stringify(r.json) };
            },
          },
          ui: { log: () => {}, status: () => {} },
          clock: { now: async () => Date.now(), every: () => {} },
        };
        const system = (await hooks.get("prompt.compose")!($, {}, async () => ({}))) as { sections?: Array<{ text: string }> };
        // The SDK runtime submits a message as origin 'sdk', the TUI as 'composer': the same hook.
        const submitted = (await hooks.get("prompt.submit")!($, { text: message, origin: { kind: "sdk" } }, async (x: unknown) => x)) as { text: string };
        const answer = answerTo(message);
        const r = (await hooks.get("session.compact")!(
          $,
          { trigger: "manual", messages: [{ role: "user", text: submitted.text, toolUses: [], handle: `u${mods}` }, { role: "assistant", text: answer, toolUses: [], handle: `a${mods}` }] },
          async (x: unknown) => x,
        )) as { messages: Array<{ role: string; text: string }> };
        // The compaction hands back [view + requests][answer]: the session's next turn goes on from it.
        carried = fromMessages([...r.messages, { role: "user", text: "" }], true);
        return { previous: fromText(submitted.text), all: `${system.sections?.map((s) => s.text).join("\n") ?? ""}\n${submitted.text}` };
      } finally {
        await e.close();
      }
    },
  };
}

/** Antigravity: AgyEngine over a fake agy, a new host per turn (a restart of the daemon). */
function agyBench(): TurnBench {
  let n = 0;
  return {
    async turn(profile, message) {
      // As agy 1.5.32: instructions in _meta, embedded resources taken (the view goes as one), slash commands scanned.
      const agent = await new FakeAgent({ meta: { antigravity: { systemPrompt: { append: true } } }, embeddedContext: true, slashCommands: ["compact"] }).listen();
      const host = new AgyHost(join(TMP, `agy${++n}`));
      try {
        const e = await host.engine("kit", profile, {
          env: { ...ENV, DINOBOT_AGY_ASK_PERMISSIONS: "" },
          acp: (o) => acpSession({ ...o, ...agent.sessionOptions(), timeouts: TEST_TIMEOUTS }),
          print: async () => ({ text: "summary", result: { status: "SUCCESS", response: "summary" } }),
        });
        e.resume();
        await e.session.send({ id: `m${n}`, parts: [{ type: "text", text: message }] });
        await until(() => agent.prompts.length === 1, "agy's prompt", 15_000);
        // What agy's model reads: the blocks joined, resources as agy renders them.
        const text = agent.requests[0]!;
        const meta = JSON.stringify(agent.newSessions[0]?._meta ?? {});
        await agent.say([answerTo(message)]);
        await agent.finish();
        await until(() => e.quiet(), "agy's turn end", 15_000);
        return { previous: fromText(text), all: `${meta}\n${text}` };
      } finally {
        await host.close();
        await agent.close();
      }
    },
  };
}

/** pi: real Pi with pi-optchat in a child process (a new Pi session each time), one turn. */
function piBench(): TurnBench {
  let n = 0;
  return {
    async turn(profile, message) {
      const out = join(TMP, `pi${++n}.json`);
      const home = join(profile, "..", "..");
      await promisify(execFile)(process.execPath, [join(OPTCHAT, "node_modules", "tsx", "dist", "cli.mjs"), join(OPTCHAT, "test", "pi-turn.ts"), home, profile.split("/").at(-1)!, message, out], {
        cwd: OPTCHAT,
        env: { ...ENV, OPTCHAT_HOME: home },
        timeout: 60_000,
      });
      const seen = JSON.parse(readFileSync(out, "utf8")) as { system: string; messages: Array<{ role: string; text: string }> };
      return { previous: fromMessages(seen.messages, false), all: `${seen.system}\n${seen.messages.map((m) => m.text).join("\n")}` };
    },
  };
}

/** Codex: CodexEngine over a fake codex app-server, a new host per turn (fresh thread / engine switch). */
function codexBench(): TurnBench {
  let n = 0;
  return {
    async turn(profile, message) {
      const server = new FakeCodexServer();
      const host = new CodexHost(join(TMP, `codex${++n}`));
      try {
        const e = await host.engine("kit", profile, {
          env: { ...ENV, DINOBOT_CODEX_ASK_PERMISSIONS: "" },
          codex: (o) => createCodexSession({ ...o, connect: server.connect, interruptTimeoutMs: 500 }),
          complete: async () => ({ text: "summary" }),
        });
        e.resume();
        await e.session.send({ id: `cm${n}`, parts: [{ type: "text", text: message }] });
        await until(() => server.turns.length === 1, "codex's prompt", 15_000);
        const text = server.turns[0]!.text;
        const dev = String(server.startedThreads[0]?.developerInstructions ?? "");
        await server.say([answerTo(message)]);
        await server.finish();
        await until(() => e.quiet(), "codex's turn end", 15_000);
        return { previous: fromText(text), all: `${dev}\n${text}` };
      } finally {
        await host.close();
      }
    },
  };
}

const BENCHES: Record<string, () => TurnBench> = { pi: piBench, "claude-code": ccBench, antigravity: agyBench, codex: codexBench };

// ------------------------------------------------------------------------------------------------------------ tests

describe("the turn context (caps.turnContext): every engine's next turn carries the previous exchange", () => {
  it("every engine in the table has a bench here and states how it takes the turn context", () => {
    for (const e of ENGINES) {
      assert.ok(BENCHES[e.id], `${e.id}: no turn-context bench in test/turn-context.test.ts`);
      assert.notEqual(e.caps.turnContext, "none", `${e.id}: caps.turnContext`);
      for (const caps of Object.values(e.runtimes ?? {})) assert.notEqual(caps.turnContext, "none", `${e.id}: a runtime's caps.turnContext`);
    }
  });

  // Every ordered pair, the same engine twice too (a restart: every bench's turn is a new session).
  const ids = ENGINES.map((e) => e.id);
  let pairs = 0;
  for (const from of ids)
    for (const to of ids) {
      it(`${from} → ${to}${from === to ? " (a restart)" : ""}: the first turn has ${from}'s exchange and the standing instructions`, { timeout: 120_000 }, async () => {
        const profile = profileDir(`p${++pairs}`);
        const a = BENCHES[from]!();
        const first = await a.turn(profile, `question one for ${from}`);
        assert.equal(first.previous, null, `${from}: nothing to carry before the first turn`);
        if (a.carried) assert.deepEqual(a.carried(), { requests: [`question one for ${from}`], answer: answerTo(`question one for ${from}`) }, `${from}: its own carry-over`);
        const b = from === to ? a : BENCHES[to]!();
        const next = await b.turn(profile, `question two for ${to}`);
        // TURN_CONTEXT_CAPTURES=<dir>: each second turn's request as text, for a report.
        if (process.env.TURN_CONTEXT_CAPTURES) writeFileSync(join(process.env.TURN_CONTEXT_CAPTURES, `${from}-to-${to}.txt`), next.all);
        assert.deepEqual(next.previous, { requests: [`question one for ${from}`], answer: answerTo(`question one for ${from}`) }, `${to} after ${from}`);
        assert.ok(next.all.includes(INSTRUCTIONS), `${to}: the profile's instructions are in the turn`);
        assert.ok(next.all.indexOf(`question two for ${to}`) > next.all.indexOf("</chat>"), `${to}: the message after the view`);
      });
    }
});
