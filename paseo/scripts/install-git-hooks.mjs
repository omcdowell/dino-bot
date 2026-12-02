// `npm run prepare`: install lefthook's git hooks into this checkout's own hooks, and nowhere else.
//
// `lefthook install --force` writes to wherever git says hooks live. With a global (or any)
// core.hooksPath pointing outside the repo, that is a directory shared by every repo on the
// machine; lefthook writes its own prepare-commit-msg there, through any symlinked hook, so a
// shared dispatcher script gets overwritten and every git command in every repo runs lefthook.
// So skip (with a one-line notice) when:
//   - LEFTHOOK=0/false, or CI is set (same convention as lefthook's own postinstall);
//   - this package is not the root of its git checkout (e.g. paseo/ inside a larger monorepo:
//     the hooks would be that repo's, and lefthook would drop a lefthook.yml at its root);
//   - core.hooksPath resolves outside the repo;
//   - an existing hook in the hooks dir is a symlink to something outside the repo.
import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { isMainModule } from "./is-main-module.mjs";

const enabled = (v) => Boolean(v) && v !== "0" && v !== "false";

function real(p) {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function inside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function git(cwd, env, args) {
  const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** Decide whether `lefthook install` may run in `cwd`. Returns { install, reason }. */
export function hooksDecision({ cwd = process.cwd(), env = process.env } = {}) {
  if (env.LEFTHOOK !== undefined && !enabled(env.LEFTHOOK)) {
    return { install: false, reason: `LEFTHOOK=${env.LEFTHOOK}` };
  }
  if (enabled(env.CI)) return { install: false, reason: "CI is set" };

  const top = git(cwd, env, ["rev-parse", "--show-toplevel"]);
  if (!top) return { install: false, reason: null }; // not a git checkout (tarball install): stay quiet
  const repo = real(top);
  if (repo !== real(cwd)) {
    return {
      install: false,
      reason: `${real(cwd)} is not the root of its git checkout (${repo})`,
    };
  }
  const commonDir = git(cwd, env, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const ours = (p) => inside(p, repo) || (commonDir !== null && inside(p, real(commonDir)));

  const hooksPath = git(cwd, env, ["config", "core.hooksPath"]);
  if (hooksPath) {
    const expanded = hooksPath.replace(/^~(?=$|\/)/, env.HOME ?? "~");
    const resolved = real(path.resolve(repo, expanded));
    if (!ours(resolved)) {
      return {
        install: false,
        reason: `core.hooksPath is ${resolved}, outside this repo`,
      };
    }
  }

  const hooksDir = git(cwd, env, ["rev-parse", "--path-format=absolute", "--git-path", "hooks"]);
  if (hooksDir) {
    let names = [];
    try {
      names = readdirSync(hooksDir);
    } catch {
      // no hooks dir yet
    }
    for (const name of names) {
      const p = path.join(hooksDir, name);
      if (lstatSync(p).isSymbolicLink() && !ours(real(p))) {
        return {
          install: false,
          reason: `${p} is a symlink to ${real(p)}, outside this repo`,
        };
      }
    }
  }
  return { install: true, reason: null };
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const { install, reason } = hooksDecision();
  if (!install) {
    if (reason) console.log(`prepare: not installing lefthook git hooks (${reason})`);
    process.exit(0);
  }
  const r = spawnSync("lefthook", ["install", "--force"], { stdio: "inherit" });
  if (r.error) {
    console.error(`prepare: lefthook install failed: ${r.error.message}`);
    process.exit(1);
  }
  process.exit(r.status ?? 1);
}
