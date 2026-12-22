// UP2 finding 3: `dinobot update` replaces the bot code, but a Claude Code bot's TUI (herdr cc-<bot>) keeps the mods it
// loaded at start. The launcher stamps each TUI it starts with the code it started from and starts it again, once idle,
// when that code changed (or the TUI has no stamp). herdr and start-bot.sh are played by the test.
import { strict as assert } from "node:assert";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { CcLauncher, tuiCodeStamp } from "../server/cc/launch";

const TMP = mkdtempSync(join(tmpdir(), "cc-tui-stale-"));
after(() => rmSync(TMP, { recursive: true, force: true }));
const PLUGIN = join(import.meta.dirname, "..");

/** A copy of the plugin's claude-code/ and skills/workers/launch-cc.sh (what a TUI loads). */
function codeTree(): string {
  const d = mkdtempSync(join(TMP, "code-"));
  cpSync(join(PLUGIN, "claude-code"), join(d, "claude-code"), { recursive: true });
  mkdirSync(join(d, "skills", "workers"), { recursive: true });
  cpSync(join(PLUGIN, "skills", "workers", "launch-cc.sh"), join(d, "skills", "workers", "launch-cc.sh"));
  return join(d, "claude-code", "start-bot.sh");
}

/** herdr and start-bot.sh: agents by name; `sh` starts one on a new pane; `tab close` removes it. */
function fakeHerdr() {
  const agents = new Map<string, { pane_id: string; tab_id: string; agent_status: string }>();
  const calls: string[] = [];
  let n = 0;
  let onPrompt: (() => Promise<void>) | null = null;
  const run = async (bin: string, args: string[], env: NodeJS.ProcessEnv) => {
    if (bin === "sh") {
      calls.push(`start ${env.BOT}`);
      const name = `cc-${env.BOT}`;
      if (agents.has(name)) return { code: 0, stdout: '{"running":true}\n', stderr: "" };
      n++;
      agents.set(name, { pane_id: `w:p${n}`, tab_id: `w:t${n}`, agent_status: "idle" });
      return { code: 0, stdout: JSON.stringify({ pane: `w:p${n}`, tab: `w:t${n}`, session_file: "/s" }) + "\n", stderr: "" };
    }
    const [a, b, c] = args;
    if (a === "agent" && b === "get") {
      const x = agents.get(c!);
      return x ? { code: 0, stdout: JSON.stringify({ result: { agent: { name: c, ...x } } }), stderr: "" } : { code: 1, stdout: "", stderr: "not found" };
    }
    if (a === "tab" && b === "close") {
      calls.push(`close ${c}`);
      for (const [k, v] of agents) if (v.tab_id === c) agents.delete(k);
      return { code: 0, stdout: "{}", stderr: "" };
    }
    if (a === "agent" && b === "prompt") {
      calls.push(`prompt ${c} ${args[3]} on ${agents.get(c!)?.pane_id ?? "none"}`);
      if (onPrompt) await onPrompt();
      return { code: 0, stdout: '{"result":{}}', stderr: "" };
    }
    return { code: 9, stdout: "", stderr: "" };
  };
  return { agents, calls, run, set onPrompt(f: (() => Promise<void>) | null) { onPrompt = f; } };
}

function setup(script = codeTree()) {
  const h = fakeHerdr();
  const claudeDir = mkdtempSync(join(TMP, "claude-"));
  writeFileSync(join(claudeDir, "claude"), "");
  const stateDir = mkdtempSync(join(TMP, "state-"));
  const notes: string[] = [];
  let quiet = true;
  const launcher = () => new CcLauncher({ herdrEnv: () => ({}), script, run: h.run });
  const opts = {
    cwd: mkdtempSync(join(TMP, "bot-")),
    stateDir,
    env: { DINOBOT_CLAUDE_BIN: join(claudeDir, "claude"), PATH: "/usr/bin:/bin" },
    quiet: () => quiet,
    note: (t: string) => notes.push(t),
  };
  const stamp = () => JSON.parse(readFileSync(join(stateDir, "tui.json"), "utf8"));
  return { h, script, launcher, opts, notes, stamp, setQuiet: (q: boolean) => (quiet = q) };
}

describe("a Claude Code TUI on older bot code is started again once idle", () => {
  it("the code stamp: the mods, start-bot.sh and launch-cc.sh by content; a new mtime alone is no change", () => {
    const script = codeTree();
    const a = tuiCodeStamp(script);
    utimesSync(join(script, "..", "view", "hooks", "register.js"), new Date(0), new Date(0));
    assert.equal(tuiCodeStamp(script), a, "mtime only");
    mkdirSync(join(script, "..", "view", ".claude-plugin", "types"), { recursive: true });
    writeFileSync(join(script, "..", "view", ".claude-plugin", "types", "claude-code.d.ts"), "// 2.1.354\n");
    writeFileSync(join(script, "..", "view", "tsconfig.json"), "{}\n");
    assert.equal(tuiCodeStamp(script), a, "the type files Claude Code writes into a plugin folder are not our code");
    writeFileSync(join(script, "..", "view", "hooks", "register.js"), readFileSync(join(script, "..", "view", "hooks", "register.js"), "utf8") + "\n// v2\n");
    const b = tuiCodeStamp(script);
    assert.notEqual(b, a, "a mod changed");
    writeFileSync(join(script, "..", "..", "skills", "workers", "launch-cc.sh"), "# other\n");
    assert.notEqual(tuiCodeStamp(script), b, "launch-cc.sh changed");
  });

  it("a start records the TUI's pane and code; the same daemon code keeps it running", async () => {
    const t = setup();
    const l = t.launcher();
    await l.ensure("kit", t.opts);
    assert.deepEqual(t.h.calls, ["start kit"]);
    assert.equal(t.stamp().pane, "w:p1");
    assert.equal(t.stamp().code, tuiCodeStamp(t.script));
    await l.ensure("kit", t.opts);
    assert.deepEqual(t.h.calls, ["start kit"], "fresh: nothing closed or started");
    assert.deepEqual(t.notes, []);
  });

  it("after an update (new code, a new daemon): the idle TUI is closed and started again, stamped with the new code", async () => {
    const t = setup();
    await t.launcher().ensure("kit", t.opts);
    const old = t.stamp().code;
    writeFileSync(join(t.script, "..", "view", "hooks", "register.js"), "// the update's view mod\n");
    t.h.agents.get("cc-kit")!.agent_status = "done";
    await t.launcher().ensure("kit", t.opts); // the restarted daemon's launcher
    assert.deepEqual(t.h.calls, ["start kit", "close w:t1", "start kit"]);
    assert.equal(t.stamp().pane, "w:p2");
    assert.notEqual(t.stamp().code, old);
    assert.match(t.notes.join("\n"), /cc kit: its Claude Code TUI ran older bot code; closed, a fresh one starts/);
  });

  it("a TUI started before stamps (no tui.json) counts as older code; one started elsewhere (another pane) too", async () => {
    const t = setup();
    t.h.agents.set("cc-kit", { pane_id: "w:p9", tab_id: "w:t9", agent_status: "idle" });
    await t.launcher().ensure("kit", t.opts);
    assert.deepEqual(t.h.calls, ["close w:t9", "start kit"]);
    assert.match(t.notes[0]!, /bot code from before stamps/);
    t.h.agents.set("cc-kit", { pane_id: "w:p7", tab_id: "w:t7", agent_status: "idle" }); // replaced behind its back
    await t.launcher().ensure("kit", t.opts);
    assert.deepEqual(t.h.calls.slice(2), ["close w:t7", "start kit"]);
  });

  it("never mid-turn: herdr working, blocked or unknown, or the engine not quiet, keeps the old TUI (said); later, once idle, it goes", async () => {
    const t = setup();
    t.h.agents.set("cc-kit", { pane_id: "w:p9", tab_id: "w:t9", agent_status: "working" });
    const l = t.launcher();
    for (const st of ["working", "blocked", "unknown"]) {
      t.h.agents.get("cc-kit")!.agent_status = st;
      await l.ensure("kit", t.opts);
    }
    t.h.agents.get("cc-kit")!.agent_status = "idle";
    t.setQuiet(false); // a typed message not yet acknowledged, a turn's compaction due
    await l.ensure("kit", t.opts);
    assert.deepEqual(t.h.calls, [], "nothing closed or started");
    assert.equal(t.notes.length, 4);
    assert.match(t.notes[0]!, /kept until it is idle \(herdr: working\)/);
    assert.equal(existsSync(join(t.opts.stateDir, "tui.json")), false);
    t.setQuiet(true);
    await l.ensure("kit", t.opts);
    assert.deepEqual(t.h.calls, ["close w:t9", "start kit"]);
    // No quiet() at all (a caller that cannot tell): never restarted.
    const u = setup();
    u.h.agents.set("cc-kit", { pane_id: "w:p9", tab_id: "w:t9", agent_status: "idle" });
    await u.launcher().ensure("kit", { ...u.opts, quiet: undefined });
    assert.deepEqual(u.h.calls, []);
  });

  it("delivery waits while the TUI restarts, then types into the fresh one; a restart waits for a prompt being typed", async () => {
    const t = setup();
    t.h.agents.set("cc-kit", { pane_id: "w:p9", tab_id: "w:t9", agent_status: "idle" });
    const l = t.launcher();
    const d = l.delivery("kit");
    // A prompt under way when the restart begins: the restart waits for it, then finds the engine busy and keeps the TUI.
    let releasePrompt!: () => void;
    t.h.onPrompt = () => new Promise<void>((r) => (releasePrompt = r));
    const typing = d.prompt("hello");
    await new Promise((r) => setTimeout(r, 10));
    // quiet at the first look (the engine had not marked it yet), not at the second (the item is in flight).
    let looks = 0;
    const restart = l.ensure("kit", { ...t.opts, quiet: () => ++looks === 1 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(await d.state(), "restarting", "held while the restart decides");
    releasePrompt();
    await typing;
    await restart;
    assert.deepEqual(t.h.calls, ["prompt cc-kit hello on w:p9"], "the typed prompt's TUI was kept");
    assert.equal(looks, 2);
    assert.match(t.notes.at(-1)!, /kept until it is idle \(a turn started\)/);
    assert.equal(await d.state(), "idle");
    // Idle and quiet: closed and started; a prompt sent meanwhile goes to the fresh TUI.
    t.h.onPrompt = null;
    const again = l.ensure("kit", t.opts);
    await new Promise((r) => setTimeout(r, 0));
    const sent = d.prompt("second");
    await again;
    await sent;
    assert.deepEqual(t.h.calls.slice(1), ["close w:t9", "start kit", "prompt cc-kit second on w:p1"]);
  });
});

describe("engine.quiet(): when a restart cannot cut anything off", () => {
  it("quiet with nothing or only queued items; not with a typed, unacknowledged item, a turn or its compaction due", async () => {
    const { CcHost } = await import("../server/cc/engine");
    const host = new CcHost(join(TMP, "host"));
    try {
      const e = await host.engine("q", join(TMP, "q"));
      const typed: string[] = [];
      assert.equal(e.quiet(), true, "fresh");
      e.enqueue("hello", "c1");
      assert.equal(e.quiet(), true, "queued only: a fresh TUI gets it");
      e.setDelivery({ state: async () => "idle", sessionFile: async () => null, clear: async () => {}, prompt: async (t: string) => (typed.push(t), { ok: true as const }) });
      const end = Date.now() + 3000;
      while (!typed.length && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
      assert.equal(typed.length, 1);
      assert.equal(e.quiet(), false, "typed, no ack yet");
      await e.handle("POST", "/turn", new URLSearchParams(), { running: true, typed: true, text: "hello", origin: "composer" });
      assert.equal(e.quiet(), false, "its turn runs");
      await e.handle("POST", "/turn", new URLSearchParams(), { running: false, answered: true });
      assert.equal(e.quiet(), false, "the turn's compaction is due");
    } finally {
      await host.close();
    }
  });

  it("the provider hands the engine's quiet() to the launcher", async () => {
    const { CcHost } = await import("../server/cc/engine");
    const { createCcProvider } = await import("../server/cc/provider");
    const root = join(TMP, "bots");
    mkdirSync(join(root, "kit"), { recursive: true });
    writeFileSync(join(root, "kit", ".optchat-profile"), "kit\n");
    const host = new CcHost(join(root, ".cc"));
    const seen: Array<boolean | undefined> = [];
    const launcher = { ensure: async (_bot: string, o: { quiet?: () => boolean }) => void seen.push(o.quiet?.()), interrupt: async () => {}, running: async () => true };
    try {
      const provider = createCcProvider({ host, launcher: launcher as any, botsRoot: root, optchatHome: join(TMP, "oc") });
      const conn = await provider.connect({ versions: [1], capabilities: ["prompt.message", "prompt.image", "session.persistence"] });
      await conn.send({ type: "session.open", requestId: "r1", sessionId: "s1", history: "skip", config: { cwd: join(root, "kit"), env: {}, mcpServers: {}, settings: {}, persist: true } } as any);
      const end = Date.now() + 3000;
      while (!seen.length && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
      assert.deepEqual(seen, [true]);
    } finally {
      await host.close();
    }
  });
});
