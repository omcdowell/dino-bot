/**
 * A Claude compactor runs on the exact version its profile names (22 Dec: every profile said claude-sonnet-5-6, summaries
 * asked for Claude Code's alias `sonnet`, and Claude Code 2.1.340 ran claude-sonnet-5-5). The alias is only the fallback
 * for a version this Claude Code does not know, and status and usage name the model that ran.
 *   npx tsx --test test/compactor-exact-model.test.ts
 */
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { isUnknownModel, ModelFallback } from "../server/cc/claude-model";
import { CcEngine, type CcJob } from "../server/cc/engine";
import { CodexHost } from "../server/codex/engine";
import type { ClaudeCompleteRequest } from "../server/cc/claude-complete";
// @ts-expect-error plain JS mods, loaded by Claude Code
import { register as registerInbox } from "../claude-code/inbox/hooks/register.js";

// Short: the profile socket lives in here, and its path may have 107 bytes at most.
const TMP = join(import.meta.dirname, "..", ".test-tmp-cem");
rmSync(TMP, { recursive: true, force: true });
const cleanup: Array<() => Promise<unknown> | void> = [];
after(async () => {
  for (const c of cleanup.reverse()) await c();
  rmSync(TMP, { recursive: true, force: true });
});
let seq = 0;
const lines = (f: string) => readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const source = "[1] a line about the user's lunch: soup\n[2] another line about the walk after it";
const usage = { input_tokens: 1000, output_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const PRICES = {
  anthropic: {
    models: [
      { id: "claude-sonnet-5-5", cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } },
      { id: "claude-sonnet-5-6", cost: { input: 3, output: 20, cacheRead: 0.3, cacheWrite: 4 } },
    ],
  },
};
function profile(model: string) {
  const dir = join(TMP, `p${++seq}`);
  mkdirSync(join(dir, "pi"), { recursive: true });
  writeFileSync(join(dir, "pi", "models-store.json"), JSON.stringify(PRICES));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ compactor: { provider: "anthropic", model, thinking: "medium" } }));
  return dir;
}

/** A Claude Code session that knows `known` ids, runs `alias` for `sonnet`, and answers as 2.1.354 does. */
async function inSession(model: string, known: string[], alias: string) {
  const dir = profile(model);
  const e = await CcEngine.open(`x${seq}`, dir, { env: { PI_CODING_AGENT_DIR: join(dir, "pi") }, warn: () => {} });
  cleanup.push(() => e.close());
  const asked: string[] = [];
  const costs: Array<{ model: string | null; costUsd: number | null }> = [];
  e.onEvent((x) => void (x.type === "extra-usage" && costs.push({ model: x.model ?? null, costUsd: x.costUsd })));
  const timer = setInterval(() => {
    for (const j of e.takeJobs(4) as CcJob[]) {
      asked.push(j.model);
      const ran = j.model === "sonnet" ? alias : known.includes(j.model) ? j.model : null;
      e.jobAnswer(ran ? { id: j.id, text: "short", usage, model: ran } : { id: j.id, error: "api-error model_not_found", status: 404 });
    }
  }, 5);
  cleanup.push(() => clearInterval(timer));
  const summarise = () => e.compress({ context: "<chat></chat>", source, merge: false }, new AbortController().signal);
  return { e, dir, asked, costs, summarise };
}

describe("in-session summaries", () => {
  it("the version the profile names, when Claude Code knows it", async () => {
    const b = await inSession("claude-sonnet-5-6", ["claude-sonnet-5-5", "claude-sonnet-5-6"], "claude-sonnet-5-5");
    assert.equal(await b.summarise(), "short");
    assert.deepEqual(b.asked, ["claude-sonnet-5-6"]);
    assert.equal(b.e.compactorStatus().model, "claude-sonnet-5-6");
    assert.deepEqual(b.costs, [{ model: "claude-sonnet-5-6", costUsd: 0.023 }]);
  });

  it("a version it does not know: the alias, asked for once; status, usage and price are of the model that ran", async () => {
    const b = await inSession("claude-sonnet-9-9", ["claude-sonnet-5-5"], "claude-sonnet-5-5");
    assert.equal(await b.summarise(), "short");
    assert.equal(await b.summarise(), "short");
    assert.deepEqual(b.asked, ["claude-sonnet-9-9", "sonnet", "sonnet"]);
    assert.equal(b.e.compactorStatus().model, "claude-sonnet-5-5");
    assert.deepEqual(b.costs, Array(2).fill({ model: "claude-sonnet-5-5", costUsd: 0.012 }));
    const log = lines(join(b.dir, "compactor-usage.jsonl"));
    assert.deepEqual(log.map((l) => [l.model, l.pricedAs]), Array(2).fill(["claude-sonnet-5-5", "claude-sonnet-5-5"]));
  });

  it("any other failure is not a reason for the alias", async () => {
    const dir = profile("claude-sonnet-5-6");
    const e = await CcEngine.open(`x${seq}`, dir, { env: { PI_CODING_AGENT_DIR: join(dir, "pi") }, warn: () => {} });
    cleanup.push(() => e.close());
    const asked: string[] = [];
    const timer = setInterval(() => {
      for (const j of e.takeJobs(4) as CcJob[]) {
        asked.push(j.model);
        e.jobAnswer({ id: j.id, error: "api-error overloaded", status: 529 });
      }
    }, 5);
    cleanup.push(() => clearInterval(timer));
    await assert.rejects(e.compress({ context: "<chat></chat>", source, merge: false }, new AbortController().signal), /overloaded/);
    assert.deepEqual(asked, ["claude-sonnet-5-6"]);
  });

  it("the inbox mod posts the model Claude Code says it ran, the one asked for when it says none", async () => {
    for (const [says, want] of [["claude-sonnet-5-5", "claude-sonnet-5-5"], [undefined, "sonnet"]] as const) {
      const hooks: Record<string, (...a: any[]) => unknown> = {};
      registerInbox((name: string, f: (...a: any[]) => unknown) => (hooks[name] = f));
      let everySecond = () => {};
      let jobs: unknown[] = [{ id: "j", model: "sonnet", system: "S", prompt: [{ text: "P" }], maxTokens: 10 }];
      const posted = new Promise<any>((resolve) => {
        const $ = {
          env: { get: async () => "f" },
          fs: { read: async () => JSON.stringify({ url: "http://engine", token: "t" }) },
          http: {
            fetch: async (url: string, o: { body?: string }) => {
              if (url.endsWith("/job")) resolve(JSON.parse(o.body!));
              const json = url.includes("/jobs") ? { jobs: jobs.splice(0) } : { inbox: 0 };
              return { status: 200, text: JSON.stringify(json) };
            },
          },
          ui: { status: () => {} },
          session: { id: async () => "s", usage: async () => ({ context: {} }) },
          clock: { now: async () => 1, every: (_ms: number, f: () => void) => (everySecond = f) },
          model: { complete: async () => ({ isAnswered: true, text: "line", usage, ...(says ? { model: says } : {}) }) },
        };
        void Promise.resolve(hooks["session.start"]!($, {}, async () => {})).then(() => everySecond());
      });
      assert.equal((await posted).model, want);
      jobs = [];
    }
  });
});

describe("Codex's Claude route", () => {
  async function codex(model: string, known: string[]) {
    const dir = profile(model);
    const host = new CodexHost(join(dir, "state"));
    cleanup.push(() => host.close());
    const asked: string[] = [];
    const codexCalls: unknown[] = [];
    const e = await host.engine("kit", dir, {
      env: { ...process.env, DINOBOT_USER: "Owner" },
      complete: async (o) => (codexCalls.push(o.model), { text: "codex summary" }),
      claudeComplete: async (req: ClaudeCompleteRequest) => {
        asked.push(req.model);
        const ran = req.model === "sonnet" ? "claude-sonnet-5-5" : known.includes(req.model) ? req.model : null;
        if (!ran) throw new Error(`Claude Code returned an error result: There's an issue with the selected model (${req.model}). It may not exist or you may not have access to it.`);
        return { text: "claude summary", usage, costUsd: 0.002, model: ran };
      },
      warn: () => {},
    });
    const summarise = () => e.compress({ context: "<chat></chat>", source, merge: false }, new AbortController().signal);
    return { e, dir, asked, codexCalls, summarise };
  }

  it("the version the profile names", async () => {
    const b = await codex("claude-sonnet-5-6", ["claude-sonnet-5-6"]);
    assert.equal(await b.summarise(), "claude summary");
    assert.deepEqual(b.asked, ["claude-sonnet-5-6"]);
    assert.equal(b.e.compactorStatus().model, "claude-sonnet-5-6 (Claude Code)");
  });

  it("an unknown version: the alias, never Codex's own model; status and usage name what ran", async () => {
    const b = await codex("claude-sonnet-9-9", []);
    assert.equal(await b.summarise(), "claude summary");
    assert.equal(await b.summarise(), "claude summary");
    assert.deepEqual(b.asked, ["claude-sonnet-9-9", "sonnet", "sonnet"]);
    assert.deepEqual(b.codexCalls, []);
    assert.equal(b.e.compactorStatus().model, "claude-sonnet-5-5 (Claude Code)");
    assert.equal(lines(join(b.dir, "compactor-usage.jsonl"))[0].model, "claude-sonnet-5-5");
  });
});

describe("claude-model", () => {
  it("knows Claude Code's own words for an unknown model, and nothing else", () => {
    for (const s of [
      "api-error model_not_found", // $.model.complete, 2.1.354
      "Claude Code returned an error result: There's an issue with the selected model (claude-sonnet-9-9). It may not exist or you may not have access to it. Run --model to pick a different model.", // the SDK on 2.1.340
    ])
      assert.ok(isUnknownModel(s), s);
    for (const s of ["api-error overloaded", "api-error authentication_failed", "empty-reply", "Claude Code is not signed in", "404 page not found"]) assert.ok(!isUnknownModel(s), s);
  });

  it("tries the named version again after a while (Claude Code updates itself)", () => {
    let now = 0;
    const f = new ModelFallback(() => now);
    assert.equal(f.model("claude-sonnet-9-9"), "claude-sonnet-9-9");
    assert.equal(f.refused("claude-sonnet-9-9"), "sonnet");
    assert.equal(f.model("claude-sonnet-9-9"), "sonnet");
    now = 61 * 60_000;
    assert.equal(f.model("claude-sonnet-9-9"), "claude-sonnet-9-9");
    assert.equal(f.refused("sonnet"), null, "an alias has no fallback");
    assert.equal(f.refused("claude-mystery-1"), null, "no family, no fallback");
  });
});
