// Installs use pnpm (one content store, hard-linked into every checkout). These checks keep the
// pieces in step: a stray package-lock.json (someone ran `npm install`) or a workspace added to one
// list and not the other would install a different tree from the one CI builds.
//   node --test test/pnpm-layout.test.mjs
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const ROOT = join(import.meta.dirname, "..");
const read = (f) => readFileSync(join(ROOT, f), "utf8");
const json = (f) => JSON.parse(read(f));
const DIRS = ["paseo", "optchat", "plugins/bots", "addons/paseo-apns"];

describe("pnpm layout", () => {
  it("paseo/package.json pins pnpm by exact version (build/pnpm.sh runs that one)", () => {
    assert.match(json("paseo/package.json").packageManager ?? "", /^pnpm@\d+\.\d+\.\d+$/);
  });
  for (const d of DIRS) {
    it(`${d}: pnpm-lock.yaml, no package-lock.json, flat (hoisted) node_modules`, () => {
      assert.ok(existsSync(join(ROOT, d, "pnpm-lock.yaml")), `${d}/pnpm-lock.yaml`);
      assert.ok(!existsSync(join(ROOT, d, "package-lock.json")), `${d}/package-lock.json is back: install with build/pnpm.sh, not npm`);
      assert.match(read(`${d}/.npmrc`), /^node-linker=hoisted$/m);
      const pkg = json(`${d}/package.json`);
      assert.equal(pkg.overrides, undefined, `${d}: npm "overrides" (pnpm reads pnpm.overrides)`);
      assert.equal(pkg.allowScripts, undefined, `${d}: npm "allowScripts" (pnpm reads pnpm.onlyBuiltDependencies)`);
      assert.ok(Array.isArray(pkg.pnpm?.onlyBuiltDependencies), `${d}: pnpm.onlyBuiltDependencies (install scripts by name only)`);
      assert.ok(!pkg.pnpm.onlyBuiltDependencies.includes("lefthook"), "lefthook's postinstall overwrites git hooks");
    });
  }
  it("paseo: pnpm-workspace.yaml lists the same packages as package.json workspaces (npm run --workspace uses those)", () => {
    const yaml = read("paseo/pnpm-workspace.yaml");
    const listed = [...yaml.matchAll(/^\s+-\s+(\S+)\s*$/gm)].map((m) => m[1].replace(/^['"]|['"]$/g, ""));
    assert.deepEqual([...listed].sort(), [...json("paseo/package.json").workspaces].sort());
  });
  it("paseo: every patch is a pnpm patchedDependencies entry; nothing patches node_modules in place", () => {
    // patch-package edits installed files, which are hard links into the shared store: one install
    // would change that package in every checkout (it happened while switching to pnpm).
    const pkg = json("paseo/package.json");
    const patched = Object.values(pkg.pnpm?.patchedDependencies ?? {}).map((p) => p.replace(/^patches\//, "")).sort();
    const files = readdirSync(join(ROOT, "paseo/patches")).filter((f) => f.endsWith(".patch")).sort();
    assert.deepEqual(patched, files, "patches/*.patch and pnpm.patchedDependencies differ");
    assert.equal(pkg.devDependencies?.["patch-package"], undefined, "patch-package is back");
    assert.doesNotMatch(JSON.stringify(pkg.scripts), /patch-package|postinstall-patches/);
    for (const f of files) assert.doesNotMatch(read(`paseo/patches/${f}`), /^[-+]{3} [ab]\/node_modules\//m, `${f}: patch-package paths`);
  });
  it("paseo: workspace packages resolve from the workspace, never the registry", () => {
    const rc = read("paseo/.npmrc");
    assert.match(rc, /^link-workspace-packages=true$/m);
    assert.match(rc, /^prefer-workspace-packages=true$/m);
  });
});
