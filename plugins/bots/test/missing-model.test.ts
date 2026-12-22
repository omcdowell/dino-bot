/**
 * A summary model that is not there, as the bots' engines report it: when no other name works either, the last failure
 * holds the summaries, and /optchat names the model.
 *   npx tsx --test test/missing-model.test.ts
 */
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { CcEngine } from "../server/cc/engine";
import { ownCompactorOf } from "../server/cc/memory-host";
import { optchatCommand } from "../server/cc/profile-tools";
import { AgyError, classify as agySays } from "../server/agy/cli";
import { EngineError } from "../server/engine/contract";
import { CodexHost } from "../server/codex/engine";
import type { CodexModel } from "../server/codex/models";
import { CODEX_SUMMARY_MODEL } from "../shared/engines";

// Short: the profile socket lives in here, and its path may have 107 bytes at most.
const TMP = join(import.meta.dirname, "..", ".test-tmp-mm");
rmSync(TMP, { recursive: true, force: true });
const cleanup: Array<() => Promise<unknown> | void> = [];
after(async () => {
  for (const c of cleanup.reverse()) await c();
  rmSync(TMP, { recursive: true, force: true });
});
let seq = 0;
function profile(model: string) {
  const dir = join(TMP, `p${++seq}`);
  mkdirSync(join(dir, "pi"), { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify({ compactor: { provider: "anthropic", model, thinking: "medium" } }));
  return dir;
}
const optchat = (memory: CcEngine["memory"], dir: string) =>
  optchatCommand("", { bot: "kit", profileDir: dir, memory, busy: false, reopen: async (swap) => swap() } as Parameters<typeof optchatCommand>[1]);

/** One long message, a turn that goes ahead without its summary, and what the owner is told. */
async function held(e: { memory: CcEngine["memory"] }, dir: string, model: string) {
  e.memory.append("user", "hi ".repeat(400));
  await e.memory.settle(new AbortController().signal);
  assert.equal(e.memory.tree.size, 0, "no fallback line");
  const said = await optchat(e.memory, dir);
  assert.ok(said.includes(`\nThe summary model ${model} is not available`), said);
  assert.match(said, /Choose another summary model/);
  const log = readFileSync(join(dir, "compactor-errors.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(log.length, 1, "asked once, then held");
  assert.equal(log[0].fallback, undefined);
  assert.equal(Date.parse(log[0].retryAt) - Date.parse(log[0].time), 60_000);
}

describe("a summary model that is not there", () => {
  it("Claude Code: neither the version nor its alias", { timeout: 20_000 }, async () => {
    const dir = profile("claude-sonnet-9-9");
    const e = await CcEngine.open("mm1", dir, { env: { PI_CODING_AGENT_DIR: join(dir, "pi") }, warn: () => {} });
    cleanup.push(() => e.close());
    const asked: string[] = [];
    const timer = setInterval(() => {
      for (const j of e.takeJobs(4)) {
        asked.push(j.model);
        e.jobAnswer({ id: j.id, error: "api-error model_not_found", status: 404 });
      }
    }, 5);
    cleanup.push(() => clearInterval(timer));
    await held(e, dir, "claude-sonnet-9-9");
    assert.deepEqual(asked, ["claude-sonnet-9-9", "sonnet"]);
  });

  it("Codex: neither the Claude route nor its own model", { timeout: 20_000 }, async () => {
    const dir = profile("claude-sonnet-9-9");
    const host = new CodexHost(join(dir, "state"));
    cleanup.push(() => host.close());
    const asked: string[] = [];
    let own: string | undefined;
    const e = await host.engine("kit", dir, {
      env: { ...process.env, DINOBOT_USER: "Owner" },
      catalogue: () => [{ id: CODEX_SUMMARY_MODEL.id, label: "listed", efforts: [{ id: CODEX_SUMMARY_MODEL.level, label: "effort" }] }] as unknown as CodexModel[],
      complete: async (o) => {
        own = o.model;
        throw new Error(`unexpected status 400 Bad Request: {"detail":"The '${o.model}' model is not supported when using Codex with a ChatGPT account."}, url: https://example.com/v1/responses`);
      },
      claudeComplete: async (req) => {
        asked.push(req.model);
        throw new Error(`Claude Code returned an error result: There's an issue with the selected model (${req.model}). It may not exist or you may not have access to it.`);
      },
      warn: () => {},
    });
    e.memory.append("user", "hi ".repeat(400));
    await e.memory.settle(new AbortController().signal);
    assert.deepEqual(asked, ["claude-sonnet-9-9", "sonnet"]);
    assert.equal(e.memory.tree.size, 0);
    const said = await optchat(e.memory, dir);
    assert.match(said, /\nThe summary model .*is not available/);
    assert.equal(own, CODEX_SUMMARY_MODEL.id);
    assert.ok(said.includes(`The summary model ${own}`), said);
  });

  it("Antigravity: a name its list no longer has", { timeout: 20_000 }, async () => {
    const dir = profile("claude-sonnet-9-9");
    const text = 'Error: invalid model selection (--model "gone-1" from flag): model gone-1 is not recognized';
    const own = ownCompactorOf("Antigravity", () => "gone-1", async () => {
      const e = new AgyError(agySays(text), text);
      throw new EngineError(e.kind === "auth" ? "auth" : e.kind === "quota" ? "rate-limit" : "engine", e.message);
    });
    const e = await CcEngine.open("mm3", dir, { ownCompactor: own, warn: () => {} });
    cleanup.push(() => e.close());
    await held(e, dir, "gone-1");
  });
});
