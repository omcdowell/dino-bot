// Draft first (RO1, 14 Dec): release.yml runs on a CANDIDATE tag v<version>-rc.<n> and leaves a
// DRAFT Release for v<version>; publishing the draft (release-next.sh) creates the version tag. So a
// version tag never exists without its Release (v0.1.26 and v0.1.27 did: CI failed after the tag push).
// These run the workflow's own step scripts (build/workflow-check.py step, as preflight does) with a
// fake `gh` that records every call.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, chmodSync, existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const WF = join(ROOT, ".github/workflows/release.yml");
const wf = readFileSync(WF, "utf8");
const step = (job, name, ...kv) =>
  execFileSync("python3", [join(ROOT, "build/workflow-check.py"), "step", WF, job, name, ...kv], { encoding: "utf8" });
const TMP = join(ROOT, ".test-tmp-release-draft-first");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const VERSION = `v${JSON.parse(readFileSync(join(ROOT, "lib/product.json"), "utf8")).version}`;

function sandbox() {
  const d = mkdtempSync(join(TMP, "s-"));
  for (const x of ["build", "lib", "release-notes"]) symlinkSync(join(ROOT, x), join(d, x));
  mkdirSync(join(d, "bin"));
  writeFileSync(join(d, "out"), "");
  return d;
}
function runStep(d, script, env) {
  writeFileSync(join(d, "step.sh"), script);
  return spawnSync("bash", ["-eo", "pipefail", join(d, "step.sh")], {
    cwd: d, encoding: "utf8",
    env: { ...process.env, PATH: `${join(d, "bin")}:${process.env.PATH}`, GITHUB_OUTPUT: join(d, "out"), RUNNER_TEMP: d, ...env },
  });
}

describe("release.yml: draft first", { after: () => rmSync(TMP, { recursive: true, force: true }) }, () => {
  it("runs only on a candidate tag v*-rc.*, never on the version tag that publishing creates", () => {
    assert.match(wf, /^ {4}tags: \["v\[0-9\]\*-rc\.\*"\]$/m);
    assert.doesNotMatch(wf, /tags: \["v\[0-9\]\*"\]/);
  });

  it("candidate check: v<version>-rc.<n> of lib/product.json's version passes and names the version", () => {
    const s = step("test", "tag is a release candidate (v<major>.<minor>.<patch>[-x]-rc.<n>) of lib/product.json's version");
    for (const [ref, ok] of [[`${VERSION}-rc.1`, true], [`${VERSION}-rc.12`, true], [VERSION, false], [`${VERSION}-rc`, false], ["v9.9.9-rc.1", false]]) {
      const d = sandbox();
      const r = runStep(d, s, { GITHUB_REF_NAME: ref });
      assert.equal(r.status === 0, ok, `${ref}: ${r.stdout}${r.stderr}`);
      if (ok) assert.equal(readFileSync(join(d, "out"), "utf8"), `version=${VERSION}\n`);
    }
  });

  it("the release job makes a DRAFT for the version at the built commit (no --verify-tag, no --latest)", () => {
    const s = step("release", "the DRAFT GitHub Release (published by release-next.sh once every asset is there)");
    const d = sandbox();
    mkdirSync(join(d, "release"));
    for (const f of ["install.sh", "SHA256SUMS", "SHA256SUMS.sigstore.json"]) writeFileSync(join(d, "release", f), "x");
    // fake gh: no version tag yet; one earlier draft (id 7) of this version, one published other release
    writeFileSync(join(d, "bin/gh"), `#!/bin/sh
echo "$*" >>"${d}/calls"
case "$*" in
  "api repos/o/r/git/ref/tags/"*) exit 1 ;;
  "api repos/o/r/releases?per_page=100 --jq"*) echo 7 ;;
  *) exit 0 ;;
esac
`);
    chmodSync(join(d, "bin/gh"), 0o755);
    const r = runStep(d, s, { TAG: VERSION, GITHUB_REPOSITORY: "o/r", GITHUB_SHA: "abc123", GITHUB_SERVER_URL: "https://github.com", GITHUB_RUN_ID: "1", GITHUB_REF_NAME: `${VERSION}-rc.2` });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const calls = readFileSync(join(d, "calls"), "utf8").trim().split("\n");
    assert.ok(calls.includes("api -X DELETE repos/o/r/releases/7 --silent"), calls.join("\n"));
    const create = calls.find((c) => c.startsWith("release create"));
    assert.ok(create, calls.join("\n"));
    assert.match(create, new RegExp(`^release create ${VERSION.replace(/\./g, "\\.")} --repo o/r --draft --target abc123 `));
    assert.doesNotMatch(create, /--verify-tag|--latest/);
    assert.match(create, /release\/SHA256SUMS\.sigstore\.json/);
  });

  it("refuses when the version tag already exists (that version is out: a new version, not a new draft)", () => {
    const s = step("release", "the DRAFT GitHub Release (published by release-next.sh once every asset is there)");
    const d = sandbox();
    mkdirSync(join(d, "release"));
    writeFileSync(join(d, "bin/gh"), `#!/bin/sh\necho "$*" >>"${d}/calls"\nexit 0\n`);
    chmodSync(join(d, "bin/gh"), 0o755);
    const r = runStep(d, s, { TAG: VERSION, GITHUB_REPOSITORY: "o/r", GITHUB_SHA: "abc123", GITHUB_SERVER_URL: "https://github.com", GITHUB_RUN_ID: "1" });
    assert.notEqual(r.status, 0);
    assert.match(r.stdout, /already exists/);
    assert.ok(!readFileSync(join(d, "calls"), "utf8").includes("release create"));
  });

  it("the signature identity still accepts the candidate tag's certificate (clients already installed)", async () => {
    const { identityRegexp } = await import("../lib/signature.mjs");
    const re = new RegExp(identityRegexp());
    assert.match(`https://github.com/omcdowell/dino-bot/.github/workflows/release.yml@refs/tags/${VERSION}-rc.1`, re);
    assert.ok(existsSync(join(ROOT, "build/release-notes.sh")));
  });
});
