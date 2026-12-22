// GitHub release notes: build/release-notes.sh prints a tag's short notes (release-notes/<tag>.md)
// plus a link to the full CHANGELOG.md, and fails when the file is missing or blank, so
// release.yml stops before building or publishing.
//   node --test test/release-notes.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const ROOT = join(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "build", "release-notes.sh");
const TMP = join(ROOT, ".test-tmp-notes");
mkdirSync(TMP, { recursive: true });
after(() => rmSync(TMP, { recursive: true, force: true }));

const run = (tag, dir, repo = "o/r") =>
  spawnSync("sh", [SCRIPT, tag, repo], { encoding: "utf8", env: { ...process.env, ...(dir ? { RELEASE_NOTES_DIR: dir } : {}) } });
const notesDir = (files) => {
  const d = mkdtempSync(join(TMP, "t-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(d, name), text);
  return d;
};

// The versions whose notes must work in repo `root`: every release-notes/v*.md, and every v* tag
// reachable from HEAD, a candidate tag vX-rc.N counted as its version vX (release.yml builds at the
// candidate and publishes vX with release-notes/vX.md). Sorted, no duplicates.
const versionsToCheck = (root) => {
  const files = readdirSync(join(root, "release-notes")).filter((f) => /^v\d.*\.md$/.test(f)).map((f) => f.slice(0, -3));
  let tags = [];
  try {
    tags = execFileSync("git", ["-C", root, "tag", "--merged", "HEAD", "-l", "v[0-9]*"], { encoding: "utf8" }).split("\n").filter(Boolean);
  } catch {}
  return [...new Set([...files, ...tags.map(candidateVersion)])].sort();
};
// The same mapping as release.yml's test job (version=${GITHUB_REF_NAME%-rc.*}).
const candidateVersion = (tag) => tag.replace(/-rc\.[0-9]+$/, "");

describe("build/release-notes.sh", () => {
  it("prints the tag's notes without blank edges, then the full-changelog link at that tag", () => {
    const d = notesDir({ "v0.1.10.md": "\n### New\n- ten\n\n", "v0.1.1.md": "### Fixed\n- one\n" });
    assert.equal(run("v0.1.10", d).stdout, "### New\n- ten\n\nFull changelog: https://github.com/o/r/blob/v0.1.10/CHANGELOG.md\n");
    assert.equal(run("v0.1.1", d).stdout, "### Fixed\n- one\n\nFull changelog: https://github.com/o/r/blob/v0.1.1/CHANGELOG.md\n");
  });

  // The script itself never maps a candidate: release.yml passes it the version (v0.1.1, not v0.1.1-rc.1).
  it("fails (exit 1, a message, no output) when the notes are missing or blank, or the tag is odd", () => {
    const d = notesDir({ "v0.2.0.md": " \n\n", "v0.1.1.md": "- one\n" });
    for (const tag of ["v0.1.2", "v0.2.0", "0.1.1", "../v0.1.1", "v0.1.1-rc.1"]) {
      const r = run(tag, d);
      assert.equal(r.status, 1, tag);
      assert.equal(r.stdout, "", tag);
      assert.match(r.stderr, /release-notes/, tag);
    }
  });

  // Tags reachable from HEAD only: a clone also holds tags of other branches (v0.1.16 was tagged on
  // a release branch whose notes file this branch did not have), so `git tag -l` made the result
  // depend on which tags a clone happened to fetch. A release builds at its tag, so its own tag is
  // always here; CI's shallow checkout has none or that one.
  it("every v* tag reachable from HEAD and every notes file works, each short (at most 12 lines)", () => {
    const vs = versionsToCheck(ROOT);
    assert.ok(vs.length > 0);
    for (const v of vs) {
      const r = run(v);
      assert.equal(r.status, 0, `${v}: ${r.stderr}`);
      assert.ok(r.stdout.split("\n").length - 3 <= 12, `${v} notes are long`);
    }
  });

  // Draft first: release.yml runs at a CANDIDATE tag (vX-rc.N) and its notes are release-notes/vX.md
  // (22 Dec: CI at v0.1.28-rc.1 asked for release-notes/v0.1.28-rc.1.md and no draft was made).
  // A throwaway repo with a candidate tag, so this needs no real tag.
  it("a candidate tag vX-rc.N stands for vX: its version's notes are checked, not a notes file per candidate", () => {
    const d = mkdtempSync(join(TMP, "repo-"));
    const git = (...a) =>
      execFileSync("git", ["-C", d, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...a], { encoding: "utf8" });
    git("init", "-q");
    mkdirSync(join(d, "release-notes"));
    writeFileSync(join(d, "release-notes", "v9.9.9.md"), "### Fixed\n- nine\n");
    git("add", "-A");
    git("commit", "-q", "-m", "release v9.9.9");
    git("tag", "v9.9.9-rc.1");
    git("tag", "v9.9.9-rc.2");
    assert.deepEqual(versionsToCheck(d), ["v9.9.9"]);
    const notes = join(d, "release-notes");
    for (const v of versionsToCheck(d)) assert.equal(run(v, notes).status, 0, v);
    // A candidate of a version WITHOUT notes still fails (mapped, not skipped).
    git("tag", "v9.9.10-rc.1");
    const vs = versionsToCheck(d);
    assert.deepEqual(vs, ["v9.9.10", "v9.9.9"]);
    const r = run("v9.9.10", notes);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /release-notes\/v9\.9\.10\.md is missing/);
  });
});
