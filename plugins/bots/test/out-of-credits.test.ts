/** A summary account without credits, as the bots' engines report it: the hold, and what /optchat says. */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { classify, CompactorError, runBackground, startBackground } from "pi-optchat/api";
import { CcEngine } from "../server/cc/engine";
import { ownCompactorOf } from "../server/cc/memory-host";
import { optchatCommand } from "../server/cc/profile-tools";
import { AgyError, classify as agySays } from "../server/agy/cli";
import { CodexError, classify as codexSays } from "../server/codex/cli";
import { EngineError } from "../server/engine/contract";

const TMP = resolve(import.meta.dirname, "../../../.test-tmp-bots-credits");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const open: CcEngine[] = [];
after(async () => {
  for (const e of open) await e.close();
  rmSync(TMP, { recursive: true, force: true });
});
const until = async (what: () => boolean) => {
  while (!what()) await new Promise((r) => setTimeout(r, 5));
};
const optchat = (e: CcEngine, dir: string, args = "") =>
  optchatCommand(args, { bot: "kit", profileDir: dir, memory: e.memory, busy: false, reopen: async (swap) => swap() } as Parameters<typeof optchatCommand>[1]);

describe("a summary account without credits", () => {
  it("in-session: Claude Code's billing error holds the compactor, the bot's turn goes ahead, /optchat says so", { timeout: 20_000 }, async () => {
    const dir = join(TMP, "p1");
    const e = await CcEngine.open("oc1", dir, { warn: () => {} });
    open.push(e);
    e.memory.append("user", "hi ".repeat(400));
    const turn = e.memory.settle(new AbortController().signal);
    await until(() => e.pendingJobs > 0);
    const [j] = e.takeJobs(1);
    await e.handle("POST", "/job", new URLSearchParams(), { id: j!.id, error: "api-error billing_error", status: 400 });
    await turn;
    assert.equal(e.memory.tree.size, 0);
    assert.match(await optchat(e, dir), /\nOut of credits: .*after credits are added/);
    assert.match(readFileSync(join(dir, "compactor-errors.jsonl"), "utf8"), /billing_error/);
  });

  it("an engine's own completion keeps the status and the wait it was given", async () => {
    const run = (error: Error) =>
      ownCompactorOf("Codex", () => undefined, async () => {
        throw error;
      }).run("s", "p", new AbortController().signal) as Promise<{ error: string; status?: number; retryAfterMs?: number }>;
    assert.deepEqual(await run(new EngineError("engine", "Payment required", 402)), { error: "Payment required", status: 402 });
    const later = await run(new EngineError("rate-limit", "slow down", undefined, new Date(Date.now() + 60_000).toISOString()));
    assert.equal(later.status, 429);
    assert.ok(later.retryAfterMs! > 50_000 && later.retryAfterMs! <= 60_000);
    assert.deepEqual(await run(new EngineError("auth", "sign in")), { error: "sign in", status: 401 });
  });

  it("Codex's and agy's words reach the classifier, whatever their own guess was", async () => {
    const summary = async (label: string, error: Error) => {
      const r = (await ownCompactorOf(label, () => undefined, async () => {
        throw error;
      }).run("s", "p", new AbortController().signal)) as { error: string; status?: number };
      return classify(new CompactorError(`Compactor (${label}): ${r.error}`, r.status));
    };
    const engineError = (e: AgyError | CodexError) =>
      new EngineError(e.kind === "auth" ? "auth" : e.kind === "quota" ? "rate-limit" : "engine", e.message);
    for (const text of [
      "Quota exceeded. Check your plan and billing details.",
      "Your API key has reached its spend limit.",
      "Your workspace is out of credits. Ask your workspace owner to refill in order to continue.",
      'unexpected status 402 Payment Required: {"error":{"message":"no"}}, url: https://example.com/v1/responses',
    ])
      assert.equal(await summary("Codex", engineError(new CodexError(codexSays(text), text))), "credits", text);
    const google = "Your prepayment credits are depleted. Please go to AI Studio";
    assert.equal(await summary("Antigravity", engineError(new AgyError(agySays(google), google))), "credits");
    const plan = "You've hit your usage limit. Try again in 3 hours.";
    assert.equal(await summary("Codex", engineError(new CodexError(codexSays(plan), plan))), "busy", "a plan window resets by itself");
  });

  it("/optchat import says an import stopped for want of credits, in plain words", async () => {
    const dir = join(TMP, "p2");
    const e = await CcEngine.open("oc2", dir, { warn: () => {} });
    open.push(e);
    writeFileSync(join(dir, "config.json"), "{}");
    const entry = { kind: "user", text: "old ".repeat(400), date: "2026-01-01T00:00:00.000Z", receipt: "import:codex:c:1", origin: { source: "codex", conversation: "c", message: "1", title: "t" } };
    startBackground(dir, [entry] as unknown as Parameters<typeof startBackground>[1]);
    await runBackground(dir, async () => { throw new CompactorError("402 Payment Required", 402); }, new AbortController().signal);
    const said = await optchat(e, dir, "import");
    assert.match(said, /^Background import: stopped · 0 of 1 messages\. Out of credits: .*carries on .*after credits are added/);
    assert.doesNotMatch(said, /rate.?limit|402/);
  });
});
