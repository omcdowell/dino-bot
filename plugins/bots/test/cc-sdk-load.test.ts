// The Claude Agent SDK is not shipped (proprietary): server/cc/sdk-load.ts fetches it from the npm registry, checked
// against the registry's sha512 integrity, into $DINOBOT_HOME/claude-agent-sdk/<version>. The registry is faked.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { CLAUDE_SDK_PACKAGE, fetchSdk, findSdk, loadSdk, sdkHome } from "../server/cc/sdk-load";

const TMP = join(import.meta.dirname, "..", ".test-tmp-cc-sdk-load");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
after(() => rmSync(TMP, { recursive: true, force: true }));

/** An npm tarball of a stand-in SDK (package/ prefix, as npm packs). */
function tarball(version: string, name = CLAUDE_SDK_PACKAGE): Buffer {
  const src = join(TMP, `src-${version}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(src, "package"), { recursive: true });
  writeFileSync(join(src, "package", "package.json"), JSON.stringify({ name, version }));
  writeFileSync(join(src, "package", "sdk.mjs"), `export function query() { return "fake ${version}"; }\n`);
  execFileSync("tar", ["-czf", join(src, "p.tgz"), "-C", src, "package"]);
  return readFileSync(join(src, "p.tgz"));
}

function registry(files: Record<string, Buffer>, integrityOf: (b: Buffer) => string = (b) => `sha512-${createHash("sha512").update(b).digest("base64")}`) {
  const asked: string[] = [];
  const fetch = async (url: string) => {
    asked.push(url);
    const meta = url.match(/^https:\/\/reg\.example\/(.+)\/([^/]+)$/);
    if (meta && meta[1] === CLAUDE_SDK_PACKAGE.replace("/", "%2f") && files[meta[2]!]) {
      const v = meta[2]!;
      return { ok: true, status: 200, json: async () => ({ dist: { tarball: `https://reg.example/t/${v}.tgz`, integrity: integrityOf(files[v]!) } }), arrayBuffer: async () => new ArrayBuffer(0) };
    }
    const t = url.match(/^https:\/\/reg\.example\/t\/(.+)\.tgz$/);
    if (t && files[t[1]!]) {
      const b = files[t[1]!]!;
      return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer };
    }
    return { ok: false, status: 404, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
  };
  return { fetch, asked };
}

describe("Claude Agent SDK fetch", () => {
  it("fetched from the registry, checked, unpacked under DINOBOT_HOME; then found there", async () => {
    const env = { DINOBOT_HOME: join(TMP, "home1"), DINOBOT_NPM_REGISTRY: "https://reg.example/", PASEO_HOME: join(TMP, "paseo") };
    assert.equal(findSdk(env, "9.9.1"), null);
    const r = registry({ "9.9.1": tarball("9.9.1") });
    const dir = await fetchSdk(env, { version: "9.9.1", fetch: r.fetch });
    assert.equal(dir, sdkHome(env, "9.9.1"));
    assert.equal(dir, join(TMP, "home1", "claude-agent-sdk", "9.9.1"));
    assert.ok(existsSync(join(dir, "sdk.mjs")));
    assert.equal(findSdk(env, "9.9.1"), dir);
    assert.deepEqual(r.asked, ["https://reg.example/@anthropic-ai%2fclaude-agent-sdk/9.9.1", "https://reg.example/t/9.9.1.tgz"]);
  });

  it("a download that does not match the integrity hash changes nothing", async () => {
    const env = { PASEO_HOME: join(TMP, "paseo"), DINOBOT_HOME: join(TMP, "home2"), DINOBOT_NPM_REGISTRY: "https://reg.example" };
    const r = registry({ "9.9.2": tarball("9.9.2") }, () => `sha512-${createHash("sha512").update("something else").digest("base64")}`);
    await assert.rejects(fetchSdk(env, { version: "9.9.2", fetch: r.fetch }), /does not match npm's integrity hash/);
    assert.equal(existsSync(sdkHome(env, "9.9.2")), false);
    const sha1 = registry({ "9.9.2": tarball("9.9.2") }, () => "sha1-abc");
    await assert.rejects(fetchSdk(env, { version: "9.9.2", fetch: sha1.fetch }), /no tarball or sha512 integrity/);
    await assert.rejects(fetchSdk(env, { version: "9.9.404", fetch: r.fetch }), /HTTP 404/);
  });

  it("a package that is not the one asked for is not kept", async () => {
    const env = { PASEO_HOME: join(TMP, "paseo"), DINOBOT_HOME: join(TMP, "home3"), DINOBOT_NPM_REGISTRY: "https://reg.example" };
    const r = registry({ "9.9.3": tarball("9.9.4") });
    await assert.rejects(fetchSdk(env, { version: "9.9.3", fetch: r.fetch }), /is not @anthropic-ai\/claude-agent-sdk@9\.9\.3/);
    assert.equal(existsSync(sdkHome(env, "9.9.3")), false);
  });

  it("DINOBOT_CLAUDE_SDK_DIR is used as given, and loaded", async () => {
    const dir = join(TMP, "own-sdk");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: CLAUDE_SDK_PACKAGE, version: "1.0.0" }));
    writeFileSync(join(dir, "sdk.mjs"), `export function query() { return "own"; }\n`);
    const env = { DINOBOT_CLAUDE_SDK_DIR: dir, PASEO_HOME: join(TMP, "paseo"), DINOBOT_HOME: join(TMP, "home4") };
    assert.equal(findSdk(env), dir);
    const sdk = await loadSdk(env);
    assert.equal((sdk.query as unknown as () => string)(), "own");
    assert.equal(findSdk({ DINOBOT_CLAUDE_SDK_DIR: join(TMP, "missing") }), null);
  });
});
