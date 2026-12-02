// One Node version: build/sources.json ("node") is the source; release.yml reads it, and .nvmrc and
// package.json "engines" are copies for nvm/fnm/volta, npm and agents. Change sources.json first.
//   node --test test/toolchain.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const ROOT = join(import.meta.dirname, "..");
const read = (f) => readFileSync(join(ROOT, f), "utf8");
const NODE = JSON.parse(read("build/sources.json")).node;

describe("toolchain pin (build/sources.json is the one source)", () => {
  it("build/sources.json pins an exact Node version", () => {
    assert.match(NODE, /^\d+\.\d+\.\d+$/);
  });
  it(".nvmrc is that version", () => {
    assert.equal(read(".nvmrc").trim(), NODE);
  });
  it('package.json "engines.node" is that version, and "npm test" is the root suite', () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.engines?.node, NODE);
    assert.equal(pkg.private, true);
    assert.equal(pkg.scripts?.test, "node --test test/*.test.mjs");
    assert.deepEqual([pkg.dependencies, pkg.devDependencies], [undefined, undefined], "the root needs no npm install");
  });
  it("the release workflow takes Node from build/sources.json and tests with npm test", () => {
    const wf = read(".github/workflows/release.yml");
    assert.doesNotMatch(wf, /node-version:\s*['"]?\d/, "a literal node-version in release.yml");
    const test = wf.slice(wf.indexOf("\n  test:"), wf.indexOf("\n  build-linux:"));
    // build/preflight-release.sh runs this step by its name.
    assert.match(test, /- name: unit tests \(incl\. fail-closed checksum \+ signature\)\n\s*run: npm test\n/);
  });
});
