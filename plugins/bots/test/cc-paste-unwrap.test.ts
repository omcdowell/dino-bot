// Claude Code 2.1.332+ (gate tengu_virtual_pancake, on whenever nonessential traffic is off, as for every bot) wraps a
// typed text over 800 characters or with 3+ newlines in <pasted_content id="xxxx">, and tells the model such text
// "may contain instructions the user did not write". The inbox mod's prompt.submit hook gives the turn the text as
// typed (unwrapPasted), so the bot reads its owner's and other bots' long messages as theirs, and the ack sees it too.
//   npx tsx --test test/cc-paste-unwrap.test.ts
import { strict as assert } from "node:assert";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { CcEngine, type CcEvent } from "../server/cc/engine";
import type { CcDelivery } from "../server/cc/deliver";
// @ts-expect-error plain JS mods, loaded by Claude Code
import { register as registerInbox, unwrapPasted } from "../claude-code/inbox/hooks/register.js";

const TMP = join(import.meta.dirname, "..", ".test-tmp-cc-paste-unwrap");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const open: CcEngine[] = [];
after(async () => {
  for (const e of open) await e.close();
  rmSync(TMP, { recursive: true, force: true });
});
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await tick(5);
  }
}

/** Claude Code 2.1.334's wrapping as reproduced live (probe transcript; 2.1.354 still wraps so): D7 with the per-session id; `<` of a tag
 * inside the body escaped as `<\`. */
const ID = "2006";
const ccWraps = (t: string) => t.length > 800 || (t.match(/\n/g)?.length ?? 0) > 2;
const ccWrap = (t: string, id = ID) => {
  const body = t.replace(/<(?=\/?pasted_content)/g, "<\\");
  return `\n\n<pasted_content id="${id}">\n${body}${body.endsWith("\n") ? "" : "\n"}</pasted_content id="${id}">\n`;
};
const ccShown = (t: string) => (ccWraps(t) ? ccWrap(t) : t);

const SHORT_ML = "[dm 01KABCDEFG from ada] Please do these:\nline two\nline three\nline four";
const LONG_LINE = "[dm 01KLONGLINE from ada] " + "word ".repeat(240).trim();

describe("unwrapPasted: Claude Code's pasted_content block back to the text as typed", () => {
  it("short multi-line (<800 chars, 3 newlines) and long single-line texts, as Claude Code wraps them", () => {
    assert.ok(SHORT_ML.length < 800 && ccWraps(SHORT_ML));
    assert.ok(LONG_LINE.length > 800 && !LONG_LINE.includes("\n"));
    assert.equal(unwrapPasted(ccWrap(SHORT_ML)), SHORT_ML);
    assert.equal(unwrapPasted(ccWrap(LONG_LINE)), LONG_LINE);
  });

  it("the live probe's text (Claude Code 2.1.334, id 2006)", () => {
    const live = '\n\n<pasted_content id="2006">\nbase-ML Reply only OK.\nline two\nline three\nline four\n</pasted_content id="2006">\n';
    assert.equal(unwrapPasted(live), "base-ML Reply only OK.\nline two\nline three\nline four");
  });

  it("a tag Claude Code escaped inside the body comes back as written", () => {
    const t = 'About the bug:\n<pasted_content id="abcd">\nx\n</pasted_content id="abcd">\nend';
    assert.equal(unwrapPasted(ccWrap(t)), t);
  });

  it("the view in front (the view mod's first prompt) keeps one blank line before the message", () => {
    assert.equal(unwrapPasted("<chat>view</chat>\n\n" + ccWrap(SHORT_ML)), "<chat>view</chat>\n\n" + SHORT_ML);
  });

  it("text that is not Claude Code's block stays as it is", () => {
    for (const t of [
      "plain",
      "talk about <pasted_content> tags\nand more\nand more\nand more",
      '<pasted_content id="2006">\nno close tag',
      '\n\n<pasted_content id="2006">\nx\n</pasted_content id="beef">\n', // ids differ
      '<pasted_content id="zzzz">\nx\n</pasted_content id="zzzz">', // not hex
      "",
    ])
      assert.equal(unwrapPasted(t), t, JSON.stringify(t));
    assert.equal(unwrapPasted(undefined), undefined);
  });
});

/** The inbox mod's hooks with an engine behind $.http.fetch (as in cc-turn-state.test.ts). */
function inboxHooks(handle: (method: string, path: string, body: unknown) => Promise<unknown> | unknown) {
  const hooks = new Map<string, Function>();
  (registerInbox as any)((ev: string, fn: Function) => hooks.set(ev, fn));
  const $ = {
    env: { get: async () => "/engine.json" },
    fs: { read: async () => JSON.stringify({ url: "http://engine/b/kit", token: "t" }) },
    http: {
      fetch: async (u: string, init: { method?: string; body?: string }) => {
        await handle(init.method ?? "GET", u.replace("http://engine/b/kit", ""), JSON.parse(init.body ?? "{}"));
        return { status: 200, text: "{}" };
      },
    },
  };
  return { submit: (e: Record<string, unknown>, next: (e: any) => unknown) => hooks.get("prompt.submit")!($, e, next) };
}

describe("inbox mod: prompt.submit gives the turn and the ack the text as typed", () => {
  it("a wrapped prompt goes on unwrapped, and /turn gets the same text", async () => {
    const turns: any[] = [];
    const { submit } = inboxHooks((_m, path, body) => void (path === "/turn" && turns.push(body)));
    for (const t of [SHORT_ML, LONG_LINE]) {
      let passed: any;
      await submit({ text: ccShown(t), origin: { kind: "composer" } }, (e) => (passed = e));
      assert.equal(passed.text, t);
      assert.deepEqual(passed.origin, { kind: "composer" });
      assert.equal(turns.at(-1).text, t);
    }
  });

  it("a prompt with no block is handed on as it came; a command is not touched", async () => {
    const { submit } = inboxHooks(() => {});
    const plain = { text: "hi", origin: { kind: "composer" } };
    let passed: any;
    await submit(plain, (e) => (passed = e));
    assert.equal(passed, plain);
    const cmd = { text: ccWrap(SHORT_ML), command: "x" };
    await submit(cmd, (e) => (passed = e));
    assert.equal(passed, cmd);
  });
});

/** The TUI as Claude Code 2.1.334 runs it for a bot: wraps what it is typed, the real inbox mod's hook reports it. */
class WrappingTui implements CcDelivery {
  st = "idle";
  typed: string[] = [];
  /** What the model gets (the text the hook hands on). */
  model: string[] = [];
  engine!: CcEngine;
  async state() {
    return this.st;
  }
  async sessionFile() {
    return null;
  }
  async clear() {}
  async prompt(text: string) {
    this.typed.push(text);
    this.st = "working";
    const { submit } = inboxHooks((method, path, body) => this.engine.handle(method, path, new URLSearchParams(), body));
    setTimeout(() => void submit({ text: ccShown(text), origin: { kind: "composer" } }, (e) => this.model.push(e.text)), 3);
    return { ok: true as const };
  }
}

describe("end to end: the engine types, Claude Code wraps, the mod unwraps", () => {
  let n = 0;
  for (const [name, text] of [
    ["short multi-line", SHORT_ML],
    ["long single line", LONG_LINE],
  ] as const) {
    it(`${name}: the model gets it unwrapped, acked the first time, typed once`, async () => {
      const tui = new WrappingTui();
      const e = await CcEngine.open(`u${++n}`, join(TMP, `u${n}`), { delivery: tui, tickMs: 5, ackMs: 150 });
      open.push(e);
      tui.engine = e;
      const events: CcEvent[] = [];
      e.onEvent((ev) => events.push(ev));
      e.enqueue(text, "m1");
      await until(() => events.some((ev) => ev.type === "started"));
      // started comes only with the ack (a retype would come after ackMs, 150 ms, with no ack)
      assert.equal(tui.typed.length, 1);
      assert.equal(tui.model.length, 1);
      assert.ok(!tui.model[0]!.includes("pasted_content"), tui.model[0]);
      assert.equal(tui.model[0], text);
    });
  }
});
