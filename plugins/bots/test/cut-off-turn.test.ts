/**
 * A turn cut off while the bot writes (its process dies, the plugin reloads, the daemon stops or is killed): the text
 * the chat already showed goes into the bot's memory once, marked as cut off, before the next message, and the bot's
 * next turn has it.
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, describe, it } from "node:test";
import { AgyHost } from "../server/agy/engine";
import { parseAgyModels } from "../server/agy/cli";
import { CcEngine } from "../server/cc/engine";
import type { CcDelivery } from "../server/cc/deliver";
import { CodexHost } from "../server/codex/engine";
import { parseCodexModels } from "../server/codex/models";
import { createCodexSession } from "../server/codex/session";
import { acpSession } from "../server/engine/acp/session";
import { FakeAgent, TEST_TIMEOUTS, until } from "./acp-fake-agent";
import { FakeCodexServer } from "./codex-fake-server";

const TMP = join(import.meta.dirname, "..", ".test-tmp-cot");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const cleanup: Array<() => Promise<unknown>> = [];
after(async () => {
  for (const c of cleanup.reverse()) await c().catch(() => {});
  rmSync(TMP, { recursive: true, force: true });
});

const q = new URLSearchParams();
let n = 0;
type Rows = Array<{ kind: string; text: string }>;
const MARK = /\n\n\[Cut off here: [^\]]+\]$/;
/** The log as `kind: text`, the cut-off mark shown as `…`. */
const rows = (root: Rows) => root.map((e) => `${e.kind}: ${e.text.replace(MARK, "…")}`);

describe("Claude Code: a turn cut off while it writes", () => {
  const sdk = { selfAck: () => true, flush: async () => {}, state: async () => "idle", sessionFile: async () => null, clear: async () => {}, prompt: async () => ({ ok: true }) } as unknown as CcDelivery;
  const tui = { ...sdk, selfAck: () => false } as CcDelivery;

  async function open(dir: string, delivery = sdk) {
    const e = await CcEngine.open("cut", dir, { delivery, tickMs: 60_000 });
    cleanup.push(() => e.close());
    return e;
  }
  const fresh = (config: object = {}) => {
    const dir = join(TMP, `cc-${++n}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.json"), JSON.stringify(config));
    return dir;
  };
  /** A message taken by Claude Code: its turn runs. */
  const run = async (e: CcEngine, text: string, id: string) => {
    e.enqueue(text, id);
    e.items.find((i) => i.id === id)!.state = "submitted";
    e.saveInbox();
    await e.handle("POST", "/turn", q, { running: true, typed: true, into: false, text, origin: "sdk" });
  };
  const step = (e: CcEngine, answer: string, partial = false) => e.handle("POST", "/event", q, { type: "step", answer, ...(partial ? { partial } : {}) });
  const end = (e: CcEngine, messages: Rows) => e.handle("POST", "/turn", q, { running: false, answered: true, reason: "answer" }).then(() => e.handle("POST", "/append", q, { messages }));

  for (const how of ["the process dies", "the plugin reloads or the daemon stops", "the daemon is killed"])
    for (const toolDigest of [false, true])
      it(`${how}: the text is in memory once, in order, marked (tool digest ${toolDigest ? "on" : "off"})`, async () => {
        const dir = fresh({ toolDigest });
        let e = await open(dir);
        await run(e, "write a story", "m1");
        await step(e, "First a look.");
        await step(e, "The lighthouse", true);
        await step(e, "The lighthouse stood", true);
        if (how === "the process dies") {
          e.restarted();
          e.restarted();
        } else if (how === "the daemon is killed") {
          const copy = fresh();
          cpSync(dir, copy, { recursive: true, filter: (f) => !f.endsWith(".sock") });
          e = await open(copy);
          e.restarted();
        } else {
          await e.close();
          e = await open(dir);
          e.restarted();
        }
        const cut = ["user: write a story", "talk: First a look.", how === "the daemon is killed" ? "talk: The lighthouse…" : "talk: The lighthouse stood…"];
        assert.deepEqual(rows(e.memory.root), cut);
        const view = (await e.handle("GET", "/view", q, {})).json as { cutOff?: boolean; previous: { answer: string } };
        assert.equal(view.cutOff, true, "a resumed session is told its transcript lacks the text");
        assert.match(view.previous.answer, /The lighthouse/);

        // The resumed session's transcript has the message and the finished step; the same words may come again.
        await run(e, "go on", "m2");
        await end(e, [
          { kind: "user", text: "write a story" },
          { kind: "talk", text: "First a look." },
          { kind: "user", text: "go on" },
          { kind: "talk", text: "First a look." },
        ]);
        assert.deepEqual(rows(e.memory.root), [...cut, "user: go on", "talk: First a look."]);
        assert.equal(((await e.handle("GET", "/view", q, {})).json as { cutOff?: boolean }).cutOff, false);
      });

  it("a transcript that has more of the cut-off text than the chat showed: only the rest is added", async () => {
    const e = await open(fresh());
    await run(e, "write", "m1");
    await step(e, "One two", true);
    e.restarted();
    await run(e, "go on", "m2");
    await end(e, [{ kind: "user", text: "write" }, { kind: "talk", text: "One two three" }, { kind: "user", text: "go on" }, { kind: "talk", text: "four" }]);
    assert.deepEqual(rows(e.memory.root), ["user: write", "talk: One two…", "talk: three", "user: go on", "talk: four"]);
  });

  it("a turn its transcript logged (answered, stopped, steered) is not logged again when the session ends", async () => {
    const dir = fresh();
    const a = await open(dir);
    await run(a, "count", "m1");
    await step(a, "One, tw", true);
    await a.handle("POST", "/turn", q, { running: false, answered: false, reason: "aborted" });
    await a.handle("POST", "/append", q, { messages: [{ kind: "user", text: "count" }, { kind: "talk", text: "One, tw" }] });
    a.restarted();
    await a.close();
    const b = await open(dir);
    b.restarted();
    assert.deepEqual(rows(b.memory.root), ["user: count", "talk: One, tw"]);
  });

  it("a turn that had ended but was not logged yet: its answer is kept, and is not marked", async () => {
    const e = await open(fresh());
    await run(e, "count", "m1");
    await step(e, "One.");
    await e.handle("POST", "/turn", q, { running: false, answered: true, reason: "answer" });
    e.restarted();
    assert.deepEqual(rows(e.memory.root), ["user: count", "talk: One."]);
  });

  it("a terminal outlives the daemon and goes on with its turn: nothing is cut off, unless it died meanwhile", async () => {
    for (const died of [false, true]) {
      const dir = fresh();
      const a = await open(dir, tui);
      await run(a, "write", "m1");
      await step(a, "Half", true);
      await a.close();
      const b = await open(dir, tui);
      assert.deepEqual(rows(b.memory.root), []);
      if (died) await b.handle("POST", "/hello", q, {});
      else await end(b, [{ kind: "user", text: "write" }, { kind: "talk", text: "Half and whole" }]);
      assert.deepEqual(rows(b.memory.root), ["user: write", died ? "talk: Half…" : "talk: Half and whole"]);
    }
  });

  it("the view mod: a resumed session's first message has the memory in front only after a cut-off, and is logged without it", async () => {
    for (const cutOff of [true, false]) {
      const dir = join(TMP, `mod-${++n}`);
      mkdirSync(dir);
      writeFileSync(join(dir, "register.mjs"), readFileSync("claude-code/view/hooks/register.js", "utf8"));
      const mod = await import(pathToFileURL(join(dir, "register.mjs")).href);
      const hooks = new Map<string, Function>();
      mod.register((event: string, fn: Function) => hooks.set(event, fn));
      const context = "<chat>v</chat>\n\n<previous_exchange>\n<answer>\nThe lighthouse\n</answer>\n</previous_exchange>";
      let appended: { messages: Rows } | undefined;
      const env: Record<string, string> = { OPTCHAT_ENGINE_FILE: "/engine.json", DINOBOT_CC_RESUMED: "1" };
      const $ = {
        env: { get: async (k: string) => env[k] ?? "" },
        fs: { read: async () => JSON.stringify({ url: "http://engine/b/kit", token: "t" }), write: async () => {} },
        http: {
          fetch: async (url: string, init: { body?: string }) => {
            if (url.endsWith("/append")) appended = JSON.parse(init.body!);
            return { status: 200, text: JSON.stringify(url.includes("/view") ? { view: "<chat>v</chat>", context, total: 2, cutOff } : { ids: [] }) };
          },
        },
        ui: { log: () => {} },
      };
      const submit = async (text: string) => (await hooks.get("prompt.submit")!($, { text, origin: { kind: "sdk" } }, async (e: unknown) => e)).text as string;
      const sent = await submit("what had you written?");
      assert.equal(sent, cutOff ? `${context}\n\nwhat had you written?` : "what had you written?");
      assert.equal(await submit("and then?"), "and then?");
      const messages = [
        { role: "user", text: "<chat>old</chat>" },
        { role: "user", text: sent },
        { role: "assistant", text: "The lighthouse" },
      ];
      await hooks.get("session.compact")!($, { trigger: "manual", messages }, async (x: unknown) => x);
      assert.deepEqual(rows(appended!.messages), ["user: what had you written?", "talk: The lighthouse"]);
    }
  });
});

describe("Antigravity and Codex: a turn cut off while it writes", () => {
  const profile = (name: string) => {
    const root = join(TMP, `${name[0]}${++n}`);
    const p = join(root, "p"); // short: the socket path has a limit of 107 bytes
    mkdirSync(p, { recursive: true });
    mkdirSync(join(root, "bot"));
    writeFileSync(join(p, "config.json"), "{}");
    return { root, profile: p };
  };
  const env = { ...process.env, DINOBOT_USER: "Owner", DINOBOT_CODEX_ASK_PERMISSIONS: "", DINOBOT_AGY_ASK_PERMISSIONS: "" };

  async function agy() {
    const agent = await new FakeAgent().listen();
    cleanup.push(() => agent.close());
    const open = async (p: ReturnType<typeof profile>) => {
      const host = new AgyHost(join(p.root, "state"));
      cleanup.push(() => host.close());
      const e = await host.engine("kit", p.profile, {
        env,
        catalogue: () => parseAgyModels("gemini-4-neon-high  Gemini 4 Neon (High)\n"),
        acp: (o) => acpSession({ ...o, ...agent.sessionOptions(), timeouts: TEST_TIMEOUTS }),
        print: async () => ({ text: "s", result: { status: "SUCCESS", response: "s" } }) as never,
      });
      e.resume();
      return { e, host };
    };
    return {
      open,
      prompts: () => agent.prompts.map((p) => p.blocks.map((b) => b.text ?? "").join("\n")),
      write: (t: string) => agent.say([t]),
      finish: () => agent.finish(),
      crash: () => agent.latest().socket.destroy(),
    };
  }
  async function codex() {
    const server = new FakeCodexServer();
    const open = async (p: ReturnType<typeof profile>) => {
      const host = new CodexHost(join(p.root, "state"));
      cleanup.push(() => host.close());
      const e = await host.engine("kit", p.profile, {
        env,
        botDir: join(p.root, "bot"),
        catalogue: () => parseCodexModels(server.models),
        codex: (o) => createCodexSession({ ...o, connect: server.connect, interruptTimeoutMs: 500 }),
        complete: async () => ({ text: "s", usage: { input: 1, cacheRead: 0, output: 1 } }),
      });
      e.resume();
      return { e, host };
    };
    return {
      open,
      prompts: () => server.turns.map((t) => t.text),
      write: async (t: string) => server.write(t),
      finish: () => server.finish(),
      crash: () => server.crash(),
    };
  }

  for (const [name, make] of [["Antigravity", agy], ["Codex", codex]] as const)
    for (const how of ["the process dies", "the plugin reloads or the daemon stops", "the daemon is killed"])
      it(`${name}, ${how}: the text is in memory once, marked, and in the next turn's prompt`, async () => {
        const engine = await make();
        const p = profile(name);
        let { e, host } = await engine.open(p);
        const shown: string[] = [];
        e.session.on((ev) => void (ev.type === "text" && shown.push(ev.text)));
        await e.session.send({ id: "m1", parts: [{ type: "text", text: "write a story" }] });
        await until(() => engine.prompts().length === 1, "the prompt");
        await engine.write("The lighthouse stood");
        await until(() => shown.includes("The lighthouse stood"), "the text in the chat");
        if (how === "the process dies") {
          engine.crash();
          await until(() => !e.running, "the turn's end");
        } else if (how === "the daemon is killed") {
          const copy = profile(name);
          cpSync(p.root, copy.root, { recursive: true, filter: (f) => !f.endsWith(".sock") });
          await host.close();
          ({ e, host } = await engine.open(copy));
        } else {
          await host.close();
          ({ e, host } = await engine.open(p));
        }
        assert.deepEqual(rows(e.memory.root), ["user: write a story", "talk: The lighthouse stood…"]);
        await e.session.send({ id: "m2", parts: [{ type: "text", text: "what had you written?" }] });
        await until(() => engine.prompts().length === 2, "the next prompt");
        assert.match(engine.prompts()[1]!, /The lighthouse stood[\s\S]*Cut off here[\s\S]*what had you written\?/);
        await engine.write("That.");
        await engine.finish();
        await until(() => e.quiet(), "the next turn's end");
        assert.deepEqual(rows(e.memory.root), ["user: write a story", "talk: The lighthouse stood…", "user: what had you written?", "talk: That."]);
      });
});
