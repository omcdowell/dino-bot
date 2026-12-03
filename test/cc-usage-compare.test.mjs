// scripts/cc-usage-compare.py: per bot, day and runtime (the transcript's entrypoint), each request once, real prompts only.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const ROOT = join(import.meta.dirname, "..");
const TMP = join(ROOT, ".test-tmp-cc-usage-compare");
rmSync(TMP, { recursive: true, force: true });
after(() => rmSync(TMP, { recursive: true, force: true }));

const now = new Date().toISOString();
const user = (entrypoint, content, extra = {}) => ({ type: "user", timestamp: now, entrypoint, message: { role: "user", content }, ...extra });
const reply = (entrypoint, id, usage, model = "claude-opus-5-5") => ({ type: "assistant", timestamp: now, entrypoint, message: { id, model, usage } });
const usage = { input_tokens: 2, cache_read_input_tokens: 100, cache_creation_input_tokens: 10, output_tokens: 5 };

function transcript(bot, name, records) {
  const dir = join(TMP, ".cc", bot, "claude-config", "projects", "p");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.jsonl`), records.map((r) => JSON.stringify(r)).join("\n") + "\nnot json\n");
}

describe("cc-usage-compare", () => {
  it("splits by runtime, counts a reply's id once, skips synthetic replies, tool results, hook copies and slash commands", () => {
    transcript("ada", "tui", [
      user("cli", "hello"),
      user("cli", "<chat>view</chat> hello", { rowSource: "hook" }),
      reply("cli", "m1", usage),
      reply("cli", "m1", usage),
      user("cli", [{ type: "tool_result", content: "ok" }]),
      reply("cli", "m2", usage),
      reply("cli", "s1", { input_tokens: 0 }, "<synthetic>"),
    ]);
    transcript("ada", "sdk", [
      user("sdk-cli", "hi"),
      reply("sdk-cli", "m3", usage),
      user("sdk-cli", "<command-name>/compact</command-name>"),
      user("sdk-cli", "<local-command-stdout>Compacted</local-command-stdout>"),
      user("sdk-cli", "summary", { isCompactSummary: true }),
    ]);
    const out = JSON.parse(execFileSync("python3", [join(ROOT, "scripts", "cc-usage-compare.py"), join(TMP, ".cc"), "--json"], { encoding: "utf8" }));
    assert.deepEqual(out.totals.tui, { turns: 1, requests: 2, input: 4, cache_read: 200, cache_write: 20, output: 10 });
    assert.deepEqual(out.totals.sdk, { turns: 1, requests: 1, input: 2, cache_read: 100, cache_write: 10, output: 5 });
    assert.deepEqual(out.rateLimits, {});
    writeFileSync(join(TMP, ".cc", "ada", "usage.json"), JSON.stringify({ v: 1, rateLimitsAt: now, rateLimits: [{ kind: "five_hour", percentUsed: 12 }] }));
    const text = execFileSync("python3", [join(ROOT, "scripts", "cc-usage-compare.py"), join(TMP, ".cc")], { encoding: "utf8" });
    assert.match(text, /^ALL sdk +1 +1 /m);
    assert.match(text, /limits ada: five_hour 12%/);
  });
});
