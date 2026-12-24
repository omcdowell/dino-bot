import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { blockNpmRegistry, fetchOldServers, oldServerDir } from "../e2e/support/old-servers";

// Stands in for npm: does what FAKE_NPM says in the folder it is called in.
const FAKE_NPM = `
const fs = require("node:fs");
fs.mkdirSync("node_modules/@getpaseo/server", { recursive: true });
const { FAKE_NPM, FAKE_NPM_RIVALS } = process.env;
if (FAKE_NPM === "fail") process.exit(1);
if (FAKE_NPM === "killed") process.kill(process.pid, "SIGKILL");
for (const folder of (FAKE_NPM_RIVALS ?? "").split(":").filter(Boolean)) {
  fs.mkdirSync(folder + "/node_modules/@getpaseo/server", { recursive: true });
  fs.writeFileSync(folder + "/rival", "");
}
`;

describe("fetchOldServers", () => {
  let root: string;
  let kept: string;
  let exit: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "old-servers-"));
    kept = path.join(root, "kept");
    const npmCli = path.join(root, "npm-cli.js");
    writeFileSync(npmCli, FAKE_NPM);
    vi.stubEnv("npm_execpath", npmCli);
    vi.stubEnv("E2E_OLD_SERVERS_DIR", kept);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    exit = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("fetches each version once and keeps nothing else", () => {
    fetchOldServers();
    expect(readdirSync(kept).map((name) => name.split("-")[0])).toEqual([
      "0.2.5",
      "0.7.2",
      "0.8.0",
    ]);
    expect(oldServerDir("0.2.5")).toContain(kept);

    vi.stubEnv("FAKE_NPM", "fail");
    fetchOldServers();
    expect(exit).not.toHaveBeenCalled();
  });

  it.each(["fail", "killed"])("ends with 75 and keeps nothing when npm ends with: %s", (how) => {
    vi.stubEnv("FAKE_NPM", how);
    expect(() => fetchOldServers()).toThrow("exit 75");
    expect(readdirSync(kept)).toEqual([]);
    expect(() => oldServerDir("0.2.5")).toThrow("did not fetch");
  });

  it("does not use what a stopped install left behind", () => {
    const left = path.join(kept, ".partial-0.2.5-x", "node_modules", "@getpaseo", "server");
    mkdirSync(left, { recursive: true });
    expect(() => oldServerDir("0.2.5")).toThrow("did not fetch");
    fetchOldServers();
    expect(oldServerDir("0.2.5")).not.toContain(".partial");
  });

  it("uses the folder of a run that was ready first", () => {
    fetchOldServers();
    const folders = readdirSync(kept).map((name) => path.join(kept, name));
    for (const folder of folders) rmSync(folder, { recursive: true });
    vi.stubEnv("FAKE_NPM_RIVALS", folders.join(":"));
    fetchOldServers();
    expect(readdirSync(kept)).toEqual(folders.map((folder) => path.basename(folder)));
    for (const folder of folders) expect(readdirSync(folder)).toContain("rival");
  });
});

// A registry in a process of its own (the fetch blocks this one). It cuts the first download of
// the server half way, once the other package is in npm's cache (or can no longer get there).
const REGISTRY = `
const fs = require("node:fs"), path = require("node:path");
const [folder, cache] = process.argv.slice(1);
const stored = () => fs.existsSync(cache) && fs.readdirSync(cache, { recursive: true, withFileTypes: true }).some((e) => e.isFile());
let cut = false;
require("node:http").createServer((request, response) => {
  const name = path.basename(request.url);
  // npm also asks whether there is a newer npm.
  if (!name.endsWith(".tgz")) return response.writeHead(404).end();
  fs.appendFileSync(folder + "/requests", name + "\\n");
  const body = fs.readFileSync(path.join(folder, name));
  response.writeHead(200, { "content-length": body.length });
  if (cut || name !== "server.tgz") return response.end(body);
  cut = true;
  response.write(body.subarray(0, body.length / 2));
  const until = Date.now() + 3000;
  const wait = setInterval(() => {
    if (!stored() && Date.now() < until) return;
    clearInterval(wait);
    response.destroy();
  }, 20);
}).listen(0, "127.0.0.1", function () { console.log(this.address().port); });
`;

describe("fetchOldServers with the real npm", () => {
  let root: string;
  let locks: string;
  let registry: ChildProcess;
  let port: string;

  function pack(name: string, file: string, dependencies: Record<string, string>) {
    const folder = mkdtempSync(path.join(root, "pack-"));
    mkdirSync(path.join(folder, "package"));
    const manifest = { name, version: "1.0.0", dependencies };
    writeFileSync(path.join(folder, "package", "package.json"), JSON.stringify(manifest));
    execFileSync("tar", ["-czf", path.join(root, file), "-C", folder, "package"]);
    const hash = createHash("sha512").update(readFileSync(path.join(root, file)));
    return {
      version: "1.0.0",
      resolved: `https://registry.npmjs.org/${name}/-/${file}`,
      integrity: `sha512-${hash.digest("base64")}`,
      dependencies,
    };
  }

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), "old-servers-"));
    const dependencies = { "@getpaseo/server": "1.0.0" };
    const top = { name: "old-server", version: "1.0.0", dependencies };
    const packages = {
      "": top,
      "node_modules/@getpaseo/server": pack("@getpaseo/server", "server.tgz", { other: "1.0.0" }),
      "node_modules/other": pack("other", "other.tgz", {}),
    };
    locks = path.join(root, "locks");
    mkdirSync(path.join(locks, "1.0.0"), { recursive: true });
    writeFileSync(path.join(locks, "1.0.0", "package.json"), JSON.stringify(top));
    writeFileSync(
      path.join(locks, "1.0.0", "package-lock.json"),
      JSON.stringify({ name: top.name, version: "1.0.0", lockfileVersion: 3, packages }),
    );
    const kept = path.join(root, "kept");
    const cache = path.join(kept, ".npm-cache", "_cacache", "content-v2");
    registry = spawn(process.execPath, ["-e", REGISTRY, root, cache], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    if (!registry.stdout) throw new Error("Expected the registry's stdout");
    port = String((await once(registry.stdout, "data"))[0]).trim();
    // npm tells what it starts where it is, as it does for the suite.
    const print = ["exec", "-c", "node -p process.env.npm_execpath"];
    const npmCli = execFileSync("npm", print, { cwd: root, encoding: "utf8" }).trim();
    vi.stubEnv("npm_execpath", npmCli);
    vi.stubEnv("npm_config_registry", `http://127.0.0.1:${port}/`);
    vi.stubEnv("HOME", root);
    vi.stubEnv("E2E_OLD_SERVERS_DIR", kept);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
  });

  afterEach(() => {
    registry.kill();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("goes on after a cut download, with what it already has", () => {
    fetchOldServers(locks);
    expect(oldServerDir("1.0.0", locks)).toContain("node_modules");
    const requests = readFileSync(path.join(root, "requests"), "utf8").trim().split("\n");
    expect(requests.sort()).toEqual(["other.tgz", "server.tgz", "server.tgz"]);
  });

  it("ends with 75 when there is no registry", async () => {
    registry.kill();
    await once(registry, "exit");
    expect(() => fetchOldServers(locks)).toThrow("exit 75");
    expect(() => oldServerDir("1.0.0", locks)).toThrow("did not fetch");
    const logs = path.join(root, "kept", ".npm-cache", "_logs");
    const log = readdirSync(logs).map((name) => readFileSync(path.join(logs, name), "utf8"));
    expect(log.join()).toContain("ECONNREFUSED");
  });
});

it("blockNpmRegistry leaves npm no registry but the dead one", () => {
  vi.stubEnv("npm_config_registry", "https://registry.example.test");
  vi.stubEnv("NPM_CONFIG_USERCONFIG", "/somewhere/.npmrc");
  blockNpmRegistry();
  const npmConfig = Object.entries(process.env).filter(([name]) =>
    /^npm_config_(registry|userconfig)$/i.test(name),
  );
  expect(npmConfig).toEqual([
    ["npm_config_userconfig", expect.stringMatching(/no-registry\.npmrc$/)],
  ]);
  vi.unstubAllEnvs();
  delete process.env.npm_config_userconfig;
});
