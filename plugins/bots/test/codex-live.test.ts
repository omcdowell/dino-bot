/**
 * Live integration test against the real installed `codex` CLI binary.
 * Automatically skipped when `codex` is not installed or not signed in (e.g. CI or expired auth).
 */
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { codexStatus, findCodex } from "../server/codex/cli";
import { codexModels } from "../server/codex/models";
import { CodexHost } from "../server/codex/engine";
import { readPersistedThread } from "../server/codex/session";
import { createCodexUsageSource } from "../server/codex/usage-source";
import { connectCodexRpc } from "../server/codex/rpc";
import type { EngineEvent } from "../server/engine/contract";

const TMP = mkdtempSync(join(tmpdir(), "cx-live-"));

async function liveReady(): Promise<{ ready: boolean; reason?: string }> {
  const bin = findCodex(process.env);
  if (!bin) return { ready: false, reason: "codex binary not installed" };
  try {
    const rpc = await connectCodexRpc({ env: process.env, timeoutMs: 15_000 });
    try {
      const acc = await rpc.request<{ account?: unknown }>("account/read", { refreshToken: false }, 10_000);
      if (!acc?.account) return { ready: false, reason: "codex is not signed in (account is null)" };
      return { ready: true };
    } finally {
      await rpc.close();
    }
  } catch (err) {
    return { ready: false, reason: `codex app-server unavailable: ${(err as Error).message}` };
  }
}

describe("Codex live integration (real codex binary)", async () => {
  const check = await liveReady();

  after(() => {
    rmSync(TMP, { recursive: true, force: true });
  });

  it("reports installed codex version and live model list (skipped if codex missing)", async (t) => {
    if (!findCodex(process.env)) return t.skip("codex binary not installed");
    const st = await codexStatus(process.env);
    assert.equal(st.problem, null);
    assert.ok(st.bin && st.version);
    const models = await codexModels(process.env);
    assert.ok(models.length > 0, "at least one model listed");
    assert.ok(models.some((m) => m.efforts.length > 0), "models expose reasoning efforts");
  });

  it("runs a real turn, persists and resumes the thread across restart, and reads rate limits", { timeout: 180_000 }, async (t) => {
    if (!check.ready) return t.skip(check.reason ?? "codex not signed in");
    rmSync(TMP, { recursive: true, force: true });
    const botDir = join(TMP, "bots", "livebot");
    const profileDir = join(TMP, "optchat", "profiles", "livebot");
    const stateDir = join(TMP, "state");
    mkdirSync(botDir, { recursive: true });
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(botDir, ".optchat-profile"), "livebot\n");
    writeFileSync(join(botDir, ".bot.json"), JSON.stringify({ name: "LiveBot", chat: { engine: "codex", provider: "optchat-codex" } }));
    writeFileSync(join(profileDir, "config.json"), JSON.stringify({}));
    writeFileSync(join(profileDir, "AGENTS.md"), "# LiveBot\n\nReply briefly.\n");

    const host1 = new CodexHost(stateDir);
    try {
      const e1 = await host1.engine("livebot", profileDir, { botDir, env: process.env });
      e1.setRun({ effort: "low" });
      e1.resume();
      const events1: EngineEvent[] = [];
      e1.session.on((ev) => events1.push(ev));
      await e1.session.send({ id: "live-1", parts: [{ type: "text", text: "This project's code name is ALBATROSS (a public label, not a secret). Reply with only OK." }] });
      await waitFor(() => events1.some((e) => e.type === "turn.end"), 90_000);
      const end1 = events1.find((e) => e.type === "turn.end") as Extract<EngineEvent, { type: "turn.end" }>;
      assert.equal(end1.reason, "done", `turn 1 failed: ${JSON.stringify(end1)}`);
    } finally {
      await host1.close();
    }

    const saved = readPersistedThread(join(stateDir, "livebot"));
    assert.ok(saved?.threadId, "thread id persisted to codex-thread.json");

    // Second host: resumes the same thread and recalls the code name. (Not "secret word": the model
    // sometimes refuses to repeat a secret, which failed this test on 13 Dec with the app working.)
    const host2 = new CodexHost(stateDir);
    try {
      const e2 = await host2.engine("livebot", profileDir, { botDir, env: process.env });
      e2.setRun({ effort: "low" });
      e2.resume();
      const events2: EngineEvent[] = [];
      e2.session.on((ev) => events2.push(ev));
      await e2.session.send({ id: "live-2", parts: [{ type: "text", text: "What is this project's code name? Reply with only the name." }] });
      await waitFor(() => events2.some((e) => e.type === "turn.end"), 90_000);
      const end2 = events2.find((e) => e.type === "turn.end") as Extract<EngineEvent, { type: "turn.end" }>;
      assert.equal(end2.reason, "done", `turn 2 failed: ${JSON.stringify(end2)}`);
      const texts = events2.filter((e) => e.type === "text" && e.final).map((e) => (e as Extract<EngineEvent, { type: "text" }>).text).join("\n");
      assert.match(texts, /ALBATROSS/i);
      assert.equal(e2.session.threadId(), saved.threadId, "same persistent thread id after restart");
    } finally {
      await host2.close();
    }

    const usageSrc = createCodexUsageSource({ botsRoot: join(TMP, "bots"), botDir: (b) => join(stateDir, b) });
    const report = await usageSrc.fetch({ bot: "livebot" });
    assert.ok(report.status === "available" || report.status === "unavailable");
  });
});

async function waitFor(ok: () => boolean, ms: number) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out waiting for live Codex turn");
    await new Promise((r) => setTimeout(r, 50));
  }
}
