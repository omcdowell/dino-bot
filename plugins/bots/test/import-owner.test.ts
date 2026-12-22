/** The daemon's owner of background imports: it starts the runner again, and switches the bot over when idle. */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { backgroundState, CompactorError, importStep, lockProfile, memoryDirectory, runBackground, startBackground } from "pi-optchat/api";
import { CcHost } from "../server/cc/engine";
import { importBots, importHeld, ImportOwner, type ImportOwnerOptions } from "../server/import-owner";

const TMP = resolve(import.meta.dirname, "../../../.test-tmp-bots-import-owner");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
after(() => rmSync(TMP, { recursive: true, force: true }));

const MIN = 60_000;
const entries = Array.from({ length: 12 }, (_, i) => ({
  kind: "user",
  text: `old ${i} ` + "word ".repeat(300),
  date: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
  receipt: `import:codex:c:${i}`,
  origin: { source: "codex", conversation: "c", message: String(i), title: "t" },
})) as unknown as Parameters<typeof startBackground>[1];

type Answer = "work" | "busy" | "busy-2h" | "broke" | "die";
let n = 0;
/** One bot with a staged import; its runner runs here, with the fake provider answering as `w.answer` says. */
function world(options: Partial<ImportOwnerOptions> = {}, go = true) {
  const dir = join(TMP, `p${++n}`);
  mkdirSync(dir);
  assert.ok(startBackground(dir, entries, { go }));
  const w = { dir, now: Date.UTC(2026, 11, 1), answer: "work" as Answer, starts: 0, calls: 0, lines: [] as string[], notes: [] as string[], runs: [] as Promise<unknown>[] };
  const start = async () => {
    w.starts++;
    if (w.answer === "die") return;
    const run = runBackground(
      dir,
      async (input) => {
        w.calls++;
        if (w.answer === "busy") throw new CompactorError("429 rate_limit_error", 429);
        if (w.answer === "busy-2h") throw new CompactorError("429 rate_limit_error", 429, 120 * MIN);
        if (w.answer === "broke") throw new CompactorError('402 {"error":{"message":"Insufficient credits","code":402}}', 402);
        return `s:${input.source.length}`;
      },
      new AbortController().signal,
      undefined,
      { now: () => w.now, auto: true },
    ).catch((e: Error) => e.message);
    w.runs.push(run);
    await run;
  };
  const make = () =>
    new ImportOwner({
      bots: () => [{ bot: "kit", profileDir: dir }],
      start,
      release: async () => {},
      announce: async (_bot, text) => {
        w.lines.push(text);
        return true;
      },
      now: () => w.now,
      note: (t) => w.notes.push(t),
      ...options,
    });
  return Object.assign(w, { make, status: () => backgroundState(dir)?.status });
}

describe("background import owner", () => {
  it("rate limited: carries on after the reset, not before, and switches the bot once it is built", async () => {
    const w = world();
    const owner = w.make();
    w.answer = "busy-2h";
    await owner.tick();
    assert.equal(w.status(), "rate-limited");
    const calls = w.calls;
    w.answer = "work";
    w.now += 119 * MIN;
    await owner.tick();
    assert.equal(w.calls, calls, "no call before the reset");
    w.now += 2 * MIN;
    await owner.tick();
    assert.equal(w.status(), "ready");
    await owner.tick();
    assert.equal(w.status(), undefined);
    await owner.tick();
    assert.deepEqual(w.lines, ["Your old chats are in: 12 messages imported. The bot knows them from its next reply."]);
  });

  it("no credits: asks again slowly, and carries on once there are some", async () => {
    const w = world();
    const owner = w.make();
    w.answer = "broke";
    const at: number[] = [];
    const t0 = w.now;
    for (let k = 0; k < 180; k++) {
      const before = w.starts;
      await owner.tick();
      if (w.starts > before) at.push((w.now - t0) / MIN);
      w.now += MIN;
    }
    assert.deepEqual(at, [0, 15, 45, 105, 165]);
    w.answer = "work";
    w.now += 60 * MIN;
    await owner.tick();
    assert.equal(w.status(), "ready");
  });

  it("a killed runner is started again; one that dies at once is started ever more slowly", async () => {
    const w = world();
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(join(w.dir, "imports", "background", "runner.lock"), String(dead));
    w.answer = "die";
    const owner = w.make();
    for (let k = 0; k < 60; k++) {
      await owner.tick();
      w.now += MIN;
    }
    assert.ok(w.starts >= 5 && w.starts <= 7, `${w.starts} starts in an hour`);
    w.answer = "work";
    // A daemon restart: a new owner starts it at once.
    await w.make().tick();
    assert.equal(w.status(), "ready");
  });

  it("a live runner is left alone, also by the owner of a restarted daemon", async () => {
    const w = world();
    writeFileSync(join(w.dir, "imports", "background", "runner.lock"), String(process.pid));
    await w.make().tick();
    assert.equal(w.starts, 0);
  });

  it("two daemons' ticks never give two runners", async () => {
    const w = world();
    await Promise.all([w.make().tick(), w.make().tick()]);
    const refused = (await Promise.all(w.runs)).filter((r) => typeof r === "string" && /Another import runner/.test(r));
    assert.equal(w.starts - refused.length, 1);
    assert.equal(w.status(), "ready");
    await Promise.all([w.make().tick(), w.make().tick()]);
    assert.equal(w.lines.length, 1);
  });

  it("a user's pause and a failed import are left alone, across a restart; resume carries on", async () => {
    const w = world();
    await importStep(w.dir, "pause");
    await w.make().tick();
    w.now += 24 * 60 * MIN;
    await w.make().tick();
    assert.deepEqual([w.starts, w.status()], [0, "paused"]);
    await importStep(w.dir, "resume");
    await w.make().tick();
    assert.equal(w.status(), "ready");
    const f = world();
    const file = join(f.dir, "imports", "background", "state.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), status: "failed", reason: "x" }));
    await f.make().tick();
    assert.deepEqual([f.starts, f.status()], [0, "failed"]);
  });

  it("the user's own chat comes first: nothing starts while its account is held by a limit", async () => {
    let held = true;
    const w = world({ held: () => held });
    const owner = w.make();
    await owner.tick();
    assert.equal(w.starts, 0);
    held = false;
    await owner.tick();
    assert.equal(w.starts, 1);
    const limits = (...keys: string[]) => ({ limits: Object.fromEntries(keys.map((k) => [k, {}])) });
    assert.equal(importHeld(limits(), "anthropic"), false);
    assert.equal(importHeld(limits("pi:default"), "openrouter"), true);
    assert.equal(importHeld(limits("claude-code:default"), "anthropic"), true);
    assert.equal(importHeld(limits("claude-code:default"), "openai-codex"), false);
    assert.equal(importHeld(limits("codex:default"), "openai-codex"), true);
    assert.equal(importHeld(limits("proxy:me:five_hour"), "anthropic"), true);
  });

  it("built while the bot is mid-turn: waits, then switches once, with what was logged meanwhile", async () => {
    const host = new CcHost(join(TMP, "cc"));
    const w = world({ release: (bot) => host.releaseIdle(bot) });
    after(() => host.close());
    const engine = await host.engine("kit", w.dir);
    engine.memory.append("user", "asked during the import", undefined, "t1");
    const quiet = engine.quiet.bind(engine);
    engine.quiet = () => false;
    const owner = w.make();
    await owner.tick();
    await owner.tick();
    await owner.tick();
    assert.equal(w.status(), "ready", "the switch waits for the turn");
    assert.equal(engine.closed, false);
    assert.equal(memoryDirectory(w.dir), w.dir);
    engine.quiet = quiet;
    await owner.tick();
    await owner.tick();
    assert.equal(w.status(), undefined);
    assert.equal(w.lines.length, 1);
    assert.ok(existsSync(join(w.dir, "main")), "the previous memory is kept");
    const after_ = await host.engine("kit", w.dir);
    assert.equal(after_.memory.root.length, 13);
    assert.equal(after_.memory.root.at(-1)!.text, "asked during the import");
  });

  it("a pi bot: the profile is held by its pi process; the switch waits until that lets go", async () => {
    const w = world();
    const owner = w.make();
    await owner.tick();
    const unlock = await lockProfile(w.dir, "pi");
    await owner.tick();
    assert.equal(w.status(), "ready");
    await unlock();
    await owner.tick();
    assert.equal(w.status(), undefined);
  });

  it("a switch that cannot work is shown as failed, not tried for ever", async () => {
    const w = world();
    const owner = w.make();
    await owner.tick();
    const other = `memories/${randomUUID()}`;
    writeFileSync(join(w.dir, "active-memory.json"), JSON.stringify(other));
    mkdirSync(join(w.dir, other, "main"), { recursive: true });
    await owner.tick();
    assert.equal(w.status(), "failed");
    assert.match(await importStep(w.dir, "status"), /changed generation/);
  });

  it("the chat line waits for the chat, also across a restart, and comes once", async () => {
    const w = world({ announce: async () => false });
    const owner = w.make();
    await owner.tick();
    await owner.tick();
    assert.equal(w.status(), undefined);
    const lines: string[] = [];
    const next = new ImportOwner({ bots: () => [{ bot: "kit", profileDir: w.dir }], start: async () => {}, release: async () => {}, announce: async (_b, t) => (lines.push(t), true) });
    await next.tick();
    await next.tick();
    assert.equal(lines.length, 1);
  });

  it("finds the bots of its own folder only", () => {
    const root = join(TMP, "bots");
    for (const [name, profile] of [["kit", "kit-p"], ["plain", null], ["bad", "../x"]] as const) {
      mkdirSync(join(root, name), { recursive: true });
      if (profile) writeFileSync(join(root, name, ".optchat-profile"), `${profile}\n`);
    }
    assert.deepEqual(importBots(root, "/oc"), [{ bot: "kit", profileDir: "/oc/profiles/kit-p" }]);
    assert.deepEqual(importBots(join(TMP, "none"), "/oc"), []);
  });
});
