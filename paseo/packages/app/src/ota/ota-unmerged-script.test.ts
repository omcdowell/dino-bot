import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// ota-preview.sh --unmerged / --end-preview / --preview-status as a person runs them, on a throwaway
// repo, DinoBot home, key and certificate. The scripts, git and the signing are real. Stand-ins, first
// in PATH: `npx expo`, `systemctl` (it notes its arguments), and programs that must not be called.

const APP = path.resolve(__dirname, "../..");
const APP_PATH = "paseo/packages/app";
const TMP = path.join(APP, ".test-tmp-ota-unmerged-script");
const REPO = path.join(TMP, "repo");
const BIN = path.join(TMP, "bin");
const KEY = path.join(TMP, "key.pem");
const HOME = path.join(TMP, "home");
const DAEMON_HOME = path.join(HOME, "paseo");
const LIVE = path.join(DAEMON_HOME, "ota/ios/public-25");
const PREVIEWS = path.join(DAEMON_HOME, "ota-previews");
const UNITS = path.join(HOME, "config/systemd/user");
const DEPS_RAN = path.join(HOME, "deps-ran");
const EXPORT_FAILS = path.join(HOME, "export-fails");
const SYSTEMCTL_LOG = path.join(HOME, "systemctl.log");
const FORBIDDEN_LOG = path.join(TMP, "forbidden.log");
const FORBIDDEN = ["ssh", "scp", "bot-dm", "paseo", "dinobot", "tailscale", "curl"];
const TEAM = "MADEUP1234";
const PROJECT = "00000000-1111-4222-8333-444444444444";

const ENV: NodeJS.ProcessEnv = {
  NODE_ENV: "test",
  PATH: `${BIN}:${path.dirname(process.execPath)}:${process.env.PATH}`,
  HOME,
  TMPDIR: TMP,
  XDG_CONFIG_HOME: path.join(HOME, "config"),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  OTA_PREVIEW_WORK: TMP,
};

let server: Server;
let url = "";
let base = "";
let next = "";

function git(...args: string[]): string {
  const identity = ["-c", "user.name=test", "-c", "user.email=test@example.invalid"];
  return execFileSync("git", [...identity, ...args], {
    cwd: REPO,
    encoding: "utf8",
    env: ENV,
  }).trim();
}

function put(file: string, text: string) {
  const at = path.join(REPO, file);
  mkdirSync(path.dirname(at), { recursive: true });
  writeFileSync(at, text);
}

function program(name: string, text: string) {
  writeFileSync(path.join(BIN, name), text);
  chmodSync(path.join(BIN, name), 0o755);
}

function branch(name: string, files: Record<string, string>) {
  git("checkout", "-q", "--detach", base);
  for (const [file, text] of Object.entries(files)) put(file, text);
  git("add", "-A");
  git("commit", "-qm", name);
  git("update-ref", `refs/remotes/origin/${name}`, "HEAD");
}

// Not spawnSync: the loopback server the script asks runs in this process.
function run(command: string, args: string[], env: Record<string, string> = {}) {
  return new Promise<{ code: number | null; out: string }>((resolve, reject) => {
    const child = spawn(command, args, { cwd: REPO, env: { ...ENV, ...env } });
    let out = "";
    child.stdout.on("data", (data) => (out += data));
    child.stderr.on("data", (data) => (out += data));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out }));
  });
}

function otaPreview(args: string[], env: Record<string, string> = {}) {
  const options = ["--key", KEY, "--paseo-home", DAEMON_HOME, "--runtime-version", "public-25"];
  const script = path.join(REPO, APP_PATH, "scripts/ota-preview.sh");
  return run("bash", [script, ...args, ...options], env);
}

const typescript = path.dirname(createRequire(import.meta.url).resolve("typescript/package.json"));
const preview = (name: string, ...more: string[]) =>
  otaPreview(["--unmerged", name, "--daemon-url", url, ...more], {
    OTA_PREVIEW_DEPS_CMD: `touch '${DEPS_RAN}' && mkdir -p ${APP_PATH}/node_modules && ln -s '${typescript}' ${APP_PATH}/node_modules/typescript`,
  });
const normalUpdate = () =>
  otaPreview(["--daemon-url", url], {
    PASEO_BUNDLE_ID: "com.dinobot.test",
    PASEO_APPLE_TEAM_ID: TEAM,
    PASEO_EAS_PROJECT_ID: PROJECT,
    OTA_PREVIEW_SKIP_DEPS: "1",
  });

const served = () => JSON.parse(readFileSync(path.join(LIVE, "manifest.json"), "utf8"));
const servedFiles = () =>
  ["manifest.json", "manifest.sig"].map((name) => readFileSync(path.join(LIVE, name), "utf8"));
const servedJs = () => {
  const file = path.basename(new URL(served().launchAsset.url).pathname);
  return readFileSync(path.join(LIVE, "assets", file), "utf8").replaceAll("\n", "");
};
const servedIds = () => {
  const { ios, extra } = served().extra.expoClient;
  return [ios.appleTeamId, extra.eas.projectId];
};
const units = () => (existsSync(UNITS) ? readdirSync(UNITS).sort() : []);
const worktrees = () => git("worktree", "list").split("\n").length;
const log = () => readFileSync(path.join(PREVIEWS, "log"), "utf8");

beforeAll(() => {
  rmSync(TMP, { recursive: true, force: true });
  for (const dir of [REPO, BIN, HOME]) mkdirSync(dir, { recursive: true });
  for (const name of FORBIDDEN) {
    program(name, `#!/bin/sh\necho "${name} $*" >>'${FORBIDDEN_LOG}'\nexit 97\n`);
  }
  program("systemctl", `#!/bin/sh\necho "$*" >>'${SYSTEMCTL_LOG}'\n`);
  program(
    "npx",
    `#!/bin/sh
if [ "$2" = config ]; then
  printf '{"name":"t","ios":{"bundleIdentifier":"%s","appleTeamId":"%s"},"extra":{"eas":{"projectId":"%s"}}}' "$PASEO_BUNDLE_ID" "$PASEO_APPLE_TEAM_ID" "$PASEO_EAS_PROJECT_ID"
  exit 0
fi
[ ! -e '${EXPORT_FAILS}' ] || { echo "bundling failed: stand-in"; exit 1; }
while [ "$1" != --output-dir ]; do shift; done
cp src/app.ts "$2/index.hbc"
echo '{"fileMetadata":{"ios":{"bundle":"index.hbc","assets":[]}}}' >"$2/metadata.json"
`,
  );

  git("init", "-q");
  cpSync(path.join(APP, "scripts"), path.join(REPO, APP_PATH, "scripts"), { recursive: true });
  put(`${APP_PATH}/src/ota/preview-start.ts`, "export {};\n");
  put(`${APP_PATH}/app.config.js`, "module.exports = {};\n");
  put(`${APP_PATH}/package.json`, "{}\n");
  put(`${APP_PATH}/ota-builds.json`, "{}\n");
  put(".gitignore", "node_modules\n");
  put(`${APP_PATH}/src/app.ts`, "one\n\n\n\n\nend\n");
  put(
    `${APP_PATH}/src/drafts.ts`,
    'import type { Draft } from "./draft"; import AsyncStorage from "@react-native-async-storage/async-storage";\n',
  );
  put(`${APP_PATH}/src/draft.ts`, "export interface Draft { text: string }\n");
  put("paseo/packages/server/src/s.ts", "srv\n");
  const lock = (version: string) =>
    `lockfileVersion: 9\npackages:\n  expo-image@${version}:\n    resolution: {}\n`;
  put("paseo/pnpm-lock.yaml", lock("3.0.11"));
  mkdirSync(path.join(REPO, APP_PATH, "certs"));
  const cert = path.join(REPO, APP_PATH, "certs/ota-certificate.pem");
  execFileSync(
    "openssl",
    `req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=test -keyout`
      .split(" ")
      .concat(KEY, "-out", cert),
    { stdio: "ignore" },
  );
  chmodSync(KEY, 0o600);
  git("add", "-A");
  git("commit", "-qm", "build");
  base = git("rev-parse", "HEAD");
  const fingerprint = execFileSync(
    process.execPath,
    [path.join(REPO, APP_PATH, "scripts/ota-native-fingerprint.mjs")],
    { cwd: REPO, encoding: "utf8", env: ENV },
  ).split(" ")[1];

  const app = `${APP_PATH}/src/app.ts`;
  const serverFile = "paseo/packages/server/src/s.ts";
  branch("fix/old", { [app]: "one\n\n\n\n\nEND\n" });
  branch("fix/conflict", { [app]: "bad\n\n\n\n\nend\n" });
  branch("fix/native", { [app]: "one\n\n\n\n\nend\nx\n", "paseo/pnpm-lock.yaml": lock("3.0.12") });
  branch("fix/server", { [app]: "one\n\n\n\n\nsrv\n", [serverFile]: "new\n" });
  branch("fix/only-server", { [serverFile]: "new\n" });
  branch("fix/store", {
    [`${APP_PATH}/src/draft.ts`]: "export interface Draft { body: string }\n",
  });
  // The installed commit is one ahead of where the branches began.
  git("checkout", "-q", "--detach", base);
  put(app, "two\n\n\n\n\nend\n");
  put(
    `${APP_PATH}/ota-builds.json`,
    JSON.stringify({ "public-25": { commit: base, nativeFingerprint: fingerprint?.trim() } }),
  );
  git("commit", "-qam", "next");
  next = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/next", next);

  server = createServer((request, response) => {
    const file = path.join(LIVE, "manifest.json");
    const known =
      request.url === "/api/ota/manifest" &&
      request.headers["expo-runtime-version"] === "public-25";
    response.statusCode = known && existsSync(file) ? 200 : 404;
    response.end(response.statusCode === 200 ? readFileSync(file) : "");
  });
  return new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
}, 60_000);

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(TMP, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(HOME, { recursive: true, force: true });
  mkdirSync(DAEMON_HOME, { recursive: true });
  mkdirSync(path.join(HOME, "app"));
  writeFileSync(
    path.join(HOME, "app/MANIFEST.json"),
    JSON.stringify({ daemon: `0.11.2 ${next.slice(0, 12)}` }),
  );
});

describe("ota-preview.sh --unmerged", { timeout: 60_000 }, () => {
  it.each([[], ["--check-only"]])("wants a normal update first, options %j", async (...more) => {
    const { code, out } = await preview("fix/old", ...more);
    expect(out).toMatch(/REFUSED: no normal update for public-25.*phone-update\.sh/);
    expect(code).toBe(3);
    expect([DEPS_RAN, LIVE, PREVIEWS].filter((file) => existsSync(file))).toEqual([]);
    expect(units()).toEqual([]);
  });

  it("does no work on a served update without the app's own IDs", async () => {
    await normalUpdate();
    const good = served();
    const cases: [string, (config: typeof good) => void][] = [
      ["team ID", (c) => delete c.ios.appleTeamId],
      ["team ID", (c) => (c.ios.appleTeamId = "short")],
      ["project ID", (c) => delete c.extra.eas.projectId],
      ["bundle ID", (c) => (c.ios.bundleIdentifier = "com.example.other")],
    ];
    for (const [what, change] of cases) {
      const manifest = structuredClone(good);
      change(manifest.extra.expoClient);
      writeFileSync(path.join(LIVE, "manifest.json"), JSON.stringify(manifest));
      const before = servedFiles();
      const { code, out } = await preview("fix/old", "--check-only");
      expect(out).toContain(what);
      expect(code).toBe(3);
      expect(servedFiles()).toEqual(before);
      expect([DEPS_RAN, PREVIEWS].filter((file) => existsSync(file))).toEqual([]);
    }
  });

  it("refuses what cannot go to the phone, and leaves the served update alone", async () => {
    await normalUpdate();
    const before = servedFiles();
    const cases: [string, ...string[]][] = [
      ["fix/conflict", `does not merge onto ${next.slice(0, 10)}`, `${APP_PATH}/src/app.ts`],
      ["fix/native", "expo-image 3.0.12"],
      ["fix/server", "packages/server/src/s.ts"],
      ["fix/only-server", "nothing in fix/only-server"],
      ["fix/store", "draft.ts (used by code that stores data)"],
    ];
    for (const [name, ...reasons] of cases) {
      const { code, out } = await preview(name);
      for (const reason of ["REFUSED", ...reasons]) expect(out).toContain(reason);
      expect(code).toBe(3);
    }
    expect((await preview("fix/old", "--hours", "49")).out).toContain("--hours is at most 48");
    const check = await preview("fix/old", "--check-only");
    expect(check.out).toContain("can go to public-25 (nothing published)");
    expect(check.code).toBe(0);
    expect(servedFiles()).toEqual(before);
    expect(existsSync(PREVIEWS)).toBe(false);
    expect(units()).toEqual([]);
    expect(worktrees()).toBe(1);
  });

  it("leaves the served update and no timer behind when the export fails", async () => {
    await normalUpdate();
    const before = servedFiles();
    writeFileSync(EXPORT_FAILS, "");
    const { code, out } = await preview("fix/old");
    expect(out).toContain("bundling failed");
    expect(code).toBe(1);
    expect(servedFiles()).toEqual(before);
    expect(existsSync(path.join(PREVIEWS, "ios-public-25"))).toBe(false);
    expect(log()).toMatch(/fix\/old \w{7}: not published: .*bundling failed/);
    expect(log().trim().split("\n")).toHaveLength(1);
    expect(units()).toEqual([]);
    expect(worktrees()).toBe(1);
  });

  it("publishes the installed commit with the branch on top, and --end-preview takes it back", async () => {
    await normalUpdate();
    const normal = served();
    expect(normal.metadata.preview).toBeUndefined();
    const { code, out } = await preview("fix/old");
    expect(out).toContain("live for public-25");
    expect(code).toBe(0);
    const tip = git("rev-parse", "origin/fix/old");
    const shown = served();
    expect(shown.metadata.preview).toBe(`fix/old ${tip.slice(0, 7)}`);
    expect(servedJs()).toBe("twoEND");
    expect(servedIds()).toEqual([TEAM, PROJECT]);
    expect(git("rev-parse", "origin/next")).toBe(next);
    expect(worktrees()).toBe(1);

    const [service, timer] = units();
    const calendar = /OnCalendar=(\S+) (\S+) UTC/.exec(
      readFileSync(path.join(UNITS, timer!), "utf8"),
    )!;
    const hours = (Date.parse(`${calendar[1]}T${calendar[2]}Z`) - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(47.9);
    expect(hours).toBeLessThanOrEqual(48);
    expect(readFileSync(SYSTEMCTL_LOG, "utf8")).toContain(`--user restart ${timer}`);
    expect(service).toBe(timer!.replace(".timer", ".service"));
    expect((await otaPreview(["--preview-status"])).out).toContain("preview fix/old");

    expect((await otaPreview(["--end-preview"])).code).toBe(0);
    const ended = served();
    expect(servedJs()).toBe("twoend");
    expect(ended.metadata.preview).toBeUndefined();
    expect([normal.id, shown.id]).not.toContain(ended.id);
    expect(Date.parse(ended.createdAt)).toBeGreaterThan(Date.parse(shown.createdAt));
    expect(units()).toEqual([]);
    expect(log()).toContain("ended (taken back)");
    expect((await otaPreview(["--preview-status"])).out).toBe("no preview\n");

    expect((await otaPreview(["--end-preview"])).code).toBe(0);
    expect(served()).toEqual(ended);
  });

  it("keeps the first preview when a second fails, and replaces it when one was checked", async () => {
    await normalUpdate();
    await preview("fix/old");
    const first = servedFiles();
    writeFileSync(EXPORT_FAILS, "");
    expect((await preview("fix/server", "--checked", "looked")).code).toBe(1);
    rmSync(EXPORT_FAILS);
    expect(servedFiles()).toEqual(first);
    expect(units()).toHaveLength(2);
    expect(log()).toMatch(/fix\/server \w{7}: not published: .*bundling failed/);
    expect((await otaPreview(["--preview-status"])).out).toContain("preview fix/old");

    expect((await preview("fix/server", "--checked", "server part is unused")).code).toBe(0);
    expect(servedIds()).toEqual([TEAM, PROJECT]);
    expect(log()).toMatch(/in place of fix\/old.*checked by hand: server part is unused/);
    await otaPreview(["--end-preview"]);
    expect(servedJs()).toBe("twoend");
  });

  it("the timer's own command ends the preview, says so when it cannot, and spares a normal update", async () => {
    await normalUpdate();
    await preview("fix/old");
    const service = readFileSync(path.join(UNITS, units()[0]!), "utf8");
    const words = /ExecStart=(.*)/.exec(service)![1]!.match(/"(?:[^"\\]|\\.)*"/g)!;
    const [node, ...args] = words.map((word) => JSON.parse(word) as string);
    const tools = path.join(HOME, "tools");
    // The end removes the preview's folder and the script in it; keep a copy for the late timer.
    cpSync(path.dirname(args[0]!), tools, { recursive: true });
    const late = [path.join(tools, path.basename(args[0]!)), ...args.slice(1)];

    const away = args.map((word) => (word === KEY ? `${KEY}.away` : word));
    expect((await run(node!, away)).code).toBe(1);
    expect(log()).toContain("preview NOT ended");
    expect(served().metadata.preview).toContain("fix/old");

    expect((await run(node!, args)).code).toBe(0);
    expect(log()).toContain("ended (its time is over)");
    expect(servedJs()).toBe("twoend");
    expect(units()).toEqual([]);

    const ended = served().id;
    await preview("fix/old");
    await normalUpdate();
    expect(log()).toMatch(/fix\/old.*replaced by a normal update/);
    expect(servedJs()).toBe("twoend");
    const normal = served();
    expect(normal.id).not.toBe(ended);
    expect((await run(node!, late)).code).toBe(0);
    expect(log()).toContain("already replaced by a normal update");
    expect(served()).toEqual(normal);
    expect(units()).toEqual([]);
  });

  it("reached nothing outside this folder", () => {
    expect(existsSync(FORBIDDEN_LOG)).toBe(false);
  });
});
