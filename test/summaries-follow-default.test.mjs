// scripts/summaries-follow-default.mjs on made-up copies: dry run, apply, undo.
//   node --test test/summaries-follow-default.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, it } from "node:test";

const ROOT = join(import.meta.dirname, "..");
const TMP = join(ROOT, ".test-tmp-follow-default");
rmSync(TMP, { recursive: true, force: true });
after(() => rmSync(TMP, { recursive: true, force: true }));

const OLD = { provider: "anthropic", model: "claude-sonnet-5-6", thinking: "medium" };
const NEWEST = { provider: "anthropic", model: "claude-sonnet", thinking: "medium" };
const GPT = { provider: "openai-codex", model: "gpt-6.1-sol", thinking: "low" };
const PROFILES = {
  copy: { compactor: OLD, subagent: OLD, setup: true },
  runner: { compactor: OLD, compactorRunner: "pi", zoom: 3 },
  gpt: { compactor: GPT },
  high: { compactor: { ...OLD, thinking: "high" } },
  follows: { subagent: OLD },
};

function machine(name, compaction = OLD) {
  const bots = join(TMP, name, "bots");
  const optchat = join(TMP, name, "optchat");
  mkdirSync(bots, { recursive: true });
  writeFileSync(join(bots, ".settings.json"), JSON.stringify({ userName: "X", models: { bots: OLD, compaction, workers: null } }));
  for (const [id, config] of Object.entries(PROFILES)) {
    mkdirSync(join(optchat, "profiles", id), { recursive: true });
    writeFileSync(join(optchat, "profiles", id, "config.json"), JSON.stringify(config), { mode: 0o600 });
  }
  const run = (...args) => spawnSync(process.execPath, [join(ROOT, "scripts/summaries-follow-default.mjs"), "--bots-root", bots, "--optchat-home", optchat, ...args], { encoding: "utf8" });
  const state = () => ({
    settings: JSON.parse(readFileSync(join(bots, ".settings.json"), "utf8")),
    ...Object.fromEntries(Object.keys(PROFILES).map((id) => [id, JSON.parse(readFileSync(join(optchat, "profiles", id, "config.json"), "utf8"))])),
  });
  return { optchat, run, state, config: (id) => join(optchat, "profiles", id, "config.json") };
}

it("without --apply it only says what it would do", () => {
  const m = machine("dry");
  const before = m.state();
  const r = m.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /copy: .*follows the machine[\s\S]*gpt: own choice kept[\s\S]*Nothing was written/);
  assert.deepEqual(m.state(), before);
  assert.deepEqual(readdirSync(m.optchat), ["profiles"]);
});

it("--apply takes out the copies only and --undo puts them back; a second --apply changes nothing", () => {
  const m = machine("apply");
  const before = m.state();
  const r = m.run("--apply");
  assert.equal(r.status, 0, r.stderr);
  const { compactor: _a, ...copy } = PROFILES.copy;
  const { compactor: _b, ...runner } = PROFILES.runner;
  const moved = { ...before, settings: { ...before.settings, models: { ...before.settings.models, compaction: NEWEST } }, copy, runner };
  assert.deepEqual(m.state(), moved);
  assert.equal(statSync(m.config("copy")).mode & 0o777, 0o600);
  assert.equal(m.run("--apply").status, 0);
  assert.deepEqual(m.state(), moved);
  const undo = m.run("--undo", r.stdout.match(/--undo (\S+)/)[1]);
  assert.equal(undo.status, 0, undo.stderr);
  assert.deepEqual(m.state(), before);
});

it("--undo keeps what was chosen since; --bot also takes a bot's own choice", () => {
  const m = machine("since");
  const r = m.run("--apply", "--bot", "gpt");
  assert.deepEqual(m.state().gpt, {});
  writeFileSync(m.config("copy"), JSON.stringify({ compactor: GPT }));
  m.run("--undo", r.stdout.match(/--undo (\S+)/)[1]);
  assert.deepEqual([m.state().copy, m.state().gpt, m.state().runner.compactor], [{ compactor: GPT }, { compactor: GPT }, OLD]);
});

it("a machine not on Claude, or a config that does not parse: nothing is written", () => {
  const gpt = machine("gpt", GPT);
  assert.equal(gpt.run("--apply").status, 1);
  assert.deepEqual(gpt.state().copy, PROFILES.copy);
  const broken = machine("broken");
  writeFileSync(broken.config("runner"), "{");
  assert.notEqual(broken.run("--apply").status, 0);
  assert.deepEqual(JSON.parse(readFileSync(broken.config("copy"), "utf8")), PROFILES.copy);
});
