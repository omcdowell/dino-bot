// node --test scripts/install-git-hooks.test.mjs
// Throwaway HOME and GIT_CONFIG_GLOBAL per test; never reads or writes the real git config or hooks.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { hooksDecision } from "./install-git-hooks.mjs";

const script = fileURLToPath(new URL("./install-git-hooks.mjs", import.meta.url));
const DUMMY = "#!/bin/sh\necho fleet-dispatcher\n";
const temps = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop(), { recursive: true, force: true });
});

// A throwaway world: HOME, global git config, a repo, and a shared hooks dir whose hooks are
// symlinks to one dispatcher script (the layout lefthook overwrote on 21 Nov).
function world({ globalHooksPath = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "install-git-hooks-"));
  temps.push(root);
  const home = path.join(root, "home");
  const shared = path.join(root, "shared-hooks");
  const repo = path.join(root, "repo");
  const bin = path.join(root, "bin");
  for (const d of [home, shared, repo, bin]) mkdirSync(d);
  const gitconfig = path.join(root, "gitconfig");
  writeFileSync(gitconfig, "");
  writeFileSync(path.join(shared, "run-hook.sh"), DUMMY);
  chmodSync(path.join(shared, "run-hook.sh"), 0o755);
  for (const h of ["pre-commit", "prepare-commit-msg", "commit-msg"]) {
    symlinkSync("run-hook.sh", path.join(shared, h));
  }
  // Stand-in for `lefthook install --force`: write prepare-commit-msg into git's hooks dir,
  // following symlinks, the way lefthook 2.1.6 does.
  writeFileSync(
    path.join(bin, "lefthook"),
    '#!/bin/sh\nd=$(git rev-parse --path-format=absolute --git-path hooks)\nmkdir -p "$d"\nprintf "#!/bin/sh\\n# lefthook\\n" > "$d/prepare-commit-msg"\n',
  );
  chmodSync(path.join(bin, "lefthook"), 0o755);
  const env = {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    HOME: home,
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (cwd, ...args) => {
    const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git(repo, "init", "-q");
  if (globalHooksPath) git(repo, "config", "--global", "core.hooksPath", shared);
  const run = (cwd = repo, extra = {}) =>
    spawnSync(process.execPath, [script], { cwd, env: { ...env, ...extra }, encoding: "utf8" });
  const sharedIntact = () =>
    readFileSync(path.join(shared, "run-hook.sh"), "utf8") === DUMMY &&
    readdirSync(shared).length === 4;
  return { root, repo, shared, env, git, run, sharedIntact };
}

test("global core.hooksPath outside the repo: skips, shared hooks untouched", () => {
  const w = world({ globalHooksPath: true });
  // The old prepare (`lefthook install --force` whenever .git exists) writes through the symlink.
  spawnSync("lefthook", ["install", "--force"], { cwd: w.repo, env: w.env });
  assert.equal(w.sharedIntact(), false, "stand-in lefthook should overwrite the dispatcher");
  writeFileSync(path.join(w.shared, "run-hook.sh"), DUMMY);

  const r = w.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /not installing lefthook git hooks \(core\.hooksPath is .*outside/);
  assert.equal(w.sharedIntact(), true);
});

test("no hooksPath: installs into the repo's own .git/hooks", () => {
  const w = world();
  const r = w.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(
    readFileSync(path.join(w.repo, ".git/hooks/prepare-commit-msg"), "utf8"),
    /lefthook/,
  );
  assert.equal(w.sharedIntact(), true);
});

test("hooksPath inside the repo is fine", () => {
  const w = world();
  w.git(w.repo, "config", "core.hooksPath", ".githooks");
  assert.deepEqual(hooksDecision({ cwd: w.repo, env: w.env }), { install: true, reason: null });
});

test("LEFTHOOK=0, LEFTHOOK=false and CI skip", () => {
  const w = world();
  for (const extra of [{ LEFTHOOK: "0" }, { LEFTHOOK: "false" }, { CI: "true" }]) {
    const d = hooksDecision({ cwd: w.repo, env: { ...w.env, ...extra } });
    assert.equal(d.install, false, JSON.stringify(extra));
  }
  assert.equal(hooksDecision({ cwd: w.repo, env: { ...w.env, CI: "0" } }).install, true);
});

test("a package below the git root (paseo/ in a monorepo) skips", () => {
  const w = world();
  const sub = path.join(w.repo, "paseo");
  mkdirSync(sub);
  const r = w.run(sub);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /is not the root of its git checkout/);
  assert.deepEqual(
    readdirSync(path.join(w.repo, ".git/hooks")).filter((f) => !f.endsWith(".sample")),
    [],
  );
});

test("a repo-local hook symlinked outside the repo skips", () => {
  const w = world();
  symlinkSync(
    path.join(w.shared, "run-hook.sh"),
    path.join(w.repo, ".git/hooks/prepare-commit-msg"),
  );
  const r = w.run();
  assert.match(r.stdout, /is a symlink to .*outside this repo/);
  assert.equal(w.sharedIntact(), true);
});

test("outside a git checkout: quiet no-op", () => {
  const w = world();
  const plain = path.join(w.root, "home");
  const r = w.run(plain, { GIT_CEILING_DIRECTORIES: w.root });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "");
});
