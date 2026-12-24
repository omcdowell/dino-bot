#!/usr/bin/env node
/**
 * An unmerged branch as a named preview on the daemon owner's own phone (ota-preview.sh --unmerged).
 *
 *   ota-preview.sh --unmerged <branch> --key <key> --paseo-home <home> --daemon-url <url> \
 *     --runtime-version public-<N> [--checked "<what was checked by hand, by whom>"] [--check-only]
 *     [--installed <commit>] [--hours <n, at most 48>]
 *   ota-preview.sh --end-preview --key <key> --paseo-home <home> --runtime-version public-<N>
 *   ota-preview.sh --preview-status --paseo-home <home> --runtime-version public-<N>
 *
 * What is bundled: the commit DinoBot runs on this machine (<home>/../app/MANIFEST.json, or
 * --installed) with <branch> merged on top, in a throwaway worktree. Never the bare branch: the phone
 * would lose fixes it has. No branch moves, and the daemon is not changed or restarted.
 *
 * The developer team and the Expo project of the build are not in this source: they come from the update
 * this machine serves, so a build that was never sent a normal update cannot get a preview.
 *
 * Refused, always: no normal update was sent yet; the native side differs from the phone's build; the merge conflicts; the branch
 * brings nothing for the app; the installed commit's app cannot show a preview's name.
 * Refused unless --checked says a person looked, because no script can tell:
 *   - the branch also changes the server, the protocol or a plugin: the phone talks to the daemon
 *     that is installed, with real chats;
 *   - it changes code or types that decide what the app stores on the phone (drafts, unsent messages,
 *     saved hosts, sign-in, settings): after the preview the normal app reads what it left behind.
 *
 * The end: --end-preview serves the last normal update again under a new id and date (ota-publish.mjs
 * says why the old folder is not enough). A systemd user timer does the same after --hours; it is
 * set before the preview is published, and without it nothing is published. A normal publish simply
 * replaces a preview; the timer then finds none and stops. All of it is written to
 * <home>/ota-previews/log.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { checkNativeMatch, locateApp } from "./ota-native-fingerprint.mjs";
import { republishUpdate, servedManifest } from "./ota-publish.mjs";

const MAX_HOURS = 48;
const BUNDLE_ID = "com.dinobot.test";
const TOOLS = import.meta.dirname;
const TIMER_TOOLS = ["ota-unmerged.mjs", "ota-publish.mjs", "ota-native-fingerprint.mjs"];

class Refused extends Error {}

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function gitOrNull(cwd, args) {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
}

/** Files that never run in the app or on the daemon. */
const NOT_SHIPPED =
  /(^|\/)(docs|public-docs|e2e|tests?|__tests__|release-notes|\.github|perf)\/|\.test\.[cm]?[jt]sx?$|\.md$/;
/** Files whose content reaches the phone inside the app's JS. */
const IN_APP = [
  "paseo/packages/app/",
  "paseo/packages/highlight/",
  "paseo/packages/expo-two-way-audio/",
  "paseo/patches/",
  "paseo/pnpm-lock.yaml",
  "paseo/package.json",
];
/** Programs that run neither on the phone nor in the daemon. */
const OTHER_PROGRAMS = ["paseo/packages/desktop/", "paseo/packages/cli/"];

/** Sort the branch's changed files (repo-relative): what the app gets, and what the daemon would need. */
export function sortChanges(files) {
  const shipped = files.filter((file) => !NOT_SHIPPED.test(file));
  const under = (file, roots) => roots.some((place) => file.startsWith(place));
  return {
    app: shipped.filter((file) => under(file, IN_APP)),
    daemon: shipped.filter((file) => !under(file, IN_APP) && !under(file, OTHER_PROGRAMS)),
  };
}

const STORES =
  /AsyncStorage|async-storage|expo-file-system|expo-sqlite|expo-secure-store|createJSONStorage|\bpersist\s*\(|\bSettings\.set\b/;
const SOURCE = /^(?!.*\.test\.).*\.tsx?$/;
const ENDINGS = [".ts", ".tsx", ".native.ts", ".native.tsx", ".ios.ts", ".ios.tsx"];
const VARIANTS = ["", ...ENDINGS, ...ENDINGS.map((ending) => `/index${ending}`)];

/** The top-level types and schemas of a file: the shapes of data, without comments or layout. */
function dataShapes(ts, text) {
  const source = ts.createSourceFile(
    "f.tsx",
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const printer = ts.createPrinter({ removeComments: true });
  return source.statements
    .filter(
      (node) =>
        ts.isInterfaceDeclaration(node) ||
        ts.isTypeAliasDeclaration(node) ||
        ts.isEnumDeclaration(node) ||
        ts.isClassDeclaration(node) ||
        (ts.isVariableStatement(node) && /\bz\s*\.|Schema\b/.test(node.getText(source))),
    )
    .map((node) => printer.printNode(ts.EmitHint.Unspecified, node, source))
    .join("\n");
}

function codeOnly(ts, text) {
  const source = ts.createSourceFile(
    "f.tsx",
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  return ts.createPrinter({ removeComments: true }).printFile(source);
}

/**
 * Changed app files that can alter what the app keeps on the phone, with the reason. A file is
 * looked at when a module that stores data reaches it through imports, before or after the change:
 * any code change counts in such a module and in what it imports itself; further away, a changed type
 * or schema does.
 * @param {{ ts: typeof import("typescript"), before: Map<string, string>, after: Map<string, string> }} input
 *   the app's src files (path relative to src -> text) without and with the branch
 */
export function storageRisks({ ts, before, after }) {
  const all = new Map([...before, ...after]);
  const imports = new Map();
  const importsOf = (file) => {
    if (!imports.has(file)) {
      const names = [before.get(file), after.get(file)].flatMap((text) =>
        text === undefined ? [] : ts.preProcessFile(text).importedFiles.map((i) => i.fileName),
      );
      const found = names.flatMap((name) => {
        let base = null;
        if (name.startsWith("@/")) base = name.slice(2);
        else if (name.startsWith(".")) base = path.posix.join(path.posix.dirname(file), name);
        return base === null ? [] : VARIANTS.map((v) => base + v).filter((f) => all.has(f));
      });
      imports.set(file, found);
    }
    return imports.get(file);
  };
  const stores = [...all.keys()].filter(
    (file) => STORES.test(before.get(file) ?? "") || STORES.test(after.get(file) ?? ""),
  );
  const near = new Set(stores.flatMap(importsOf));
  const reached = new Set(stores);
  for (const file of reached) for (const next of importsOf(file)) reached.add(next);

  const risks = [];
  for (const file of [...reached].sort()) {
    const [old, now] = [before.get(file) ?? "", after.get(file) ?? ""];
    if (old === now) continue;
    if (stores.includes(file)) {
      if (codeOnly(ts, old) !== codeOnly(ts, now)) risks.push(`${file} (stores data on the phone)`);
    } else if (near.has(file)) {
      if (codeOnly(ts, old) !== codeOnly(ts, now))
        risks.push(`${file} (used by code that stores data)`);
    } else if (dataShapes(ts, old) !== dataShapes(ts, now)) {
      risks.push(`${file} (a type or schema that stored data may use)`);
    }
  }
  return risks;
}

/** Path relative to app/src -> text, at a commit. */
function sourcesAt(repo, commit, appPath) {
  const prefix = `${appPath}/src/`;
  const entries = git(repo, ["ls-tree", "-r", "-z", commit, "--", prefix])
    .split("\0")
    .filter(Boolean)
    .map((line) => ({ sha: line.split(/[ \t]/)[2], file: line.slice(line.indexOf("\t") + 1) }))
    .filter(({ file }) => SOURCE.test(file));
  const out = execFileSync("git", ["cat-file", "--batch"], {
    cwd: repo,
    input: entries.map((e) => e.sha).join("\n"),
    maxBuffer: 256 * 1024 * 1024,
  });
  const sources = new Map();
  let at = 0;
  for (const { file } of entries) {
    const eol = out.indexOf(10, at);
    const size = Number(out.toString("utf8", at, eol).split(" ")[2]);
    sources.set(file.slice(prefix.length), out.toString("utf8", eol + 1, eol + 1 + size));
    at = eol + 1 + size + 1;
  }
  return sources;
}

function list(files, max = 8) {
  const more = files.length > max ? `\n  and ${files.length - max} more` : "";
  return `\n  ${files.slice(0, max).join("\n  ")}${more}`;
}

function places({ home, platform, rv }) {
  const root = path.join(home, "ota-previews");
  const dir = path.join(root, `${platform}-${rv}`);
  const unit = `dinobot-ota-preview-end-${createHash("sha256").update(dir).digest("hex").slice(0, 8)}`;
  return {
    dir,
    unit,
    log: path.join(root, "log"),
    state: path.join(dir, "state.json"),
    normal: path.join(dir, "normal"),
    live: path.join(home, "ota", platform, rv),
  };
}

function note(p, line) {
  mkdirSync(path.dirname(p.log), { recursive: true });
  appendFileSync(p.log, `${new Date().toISOString()} ${line}\n`);
  process.stdout.write(`ota-preview: ${line}\n`);
}

function readState(p) {
  return existsSync(p.state) ? JSON.parse(readFileSync(p.state, "utf8")) : null;
}

/** The name of the preview that is served now, null when it is a normal update or nothing. */
function livePreview(p) {
  return servedManifest(p.live)?.metadata?.preview ?? null;
}

const UNIT_DIR = path.join(
  process.env.XDG_CONFIG_HOME ?? path.join(homedir(), ".config"),
  "systemd/user",
);

function systemctl(...args) {
  execFileSync("systemctl", ["--user", ...args], { stdio: ["ignore", "ignore", "pipe"] });
}

/** End the preview at `endsAt`, also when this machine was off then (Persistent). */
function setTimer(p, input, endsAt) {
  const tools = path.join(p.dir, "tools");
  mkdirSync(tools, { recursive: true });
  for (const name of TIMER_TOOLS) cpSync(path.join(TOOLS, name), path.join(tools, name));
  const command = [
    process.execPath,
    path.join(tools, "ota-unmerged.mjs"),
    "--end-preview",
    "--expired",
    "--key",
    input.key,
    "--paseo-home",
    input.home,
    "--runtime-version",
    input.rv,
    "--platform",
    input.platform,
  ].map((word) => JSON.stringify(word).replaceAll("%", "%%").replaceAll("$", "$$$$"));
  const when = `${endsAt.toISOString().slice(0, 19).replace("T", " ")} UTC`;
  mkdirSync(UNIT_DIR, { recursive: true });
  writeFileSync(
    path.join(UNIT_DIR, `${p.unit}.service`),
    `[Unit]\nDescription=End the unmerged app preview for ${input.rv}\n[Service]\nType=oneshot\nExecStart=${command.join(" ")}\n`,
  );
  writeFileSync(
    path.join(UNIT_DIR, `${p.unit}.timer`),
    `[Unit]\nDescription=End the unmerged app preview for ${input.rv}\n[Timer]\nOnCalendar=${when}\nAccuracySec=1min\nPersistent=true\n[Install]\nWantedBy=timers.target\n`,
  );
  systemctl("daemon-reload");
  systemctl("enable", `${p.unit}.timer`);
  systemctl("restart", `${p.unit}.timer`);
}

function clearPreview(p) {
  if (existsSync(path.join(UNIT_DIR, `${p.unit}.timer`))) {
    systemctl("disable", "--now", `${p.unit}.timer`);
    for (const kind of ["timer", "service"]) rmSync(path.join(UNIT_DIR, `${p.unit}.${kind}`));
    systemctl("daemon-reload");
  }
  rmSync(p.dir, { recursive: true, force: true });
}

const HOW_IT_ARRIVES =
  "The phone fetches it when the app is opened or comes to the front (it asks at most every 15 minutes, and soon after a cold start). It then runs after Settings -> About -> Restart to apply, or after closing the app fully and opening it again.";

function endPreview(input) {
  const p = places(input);
  const name = livePreview(p);
  if (!name) {
    const state = readState(p);
    clearPreview(p);
    note(p, state ? `${state.name}: already replaced by a normal update` : "no preview is live");
    return;
  }
  const why = input.expired ? "its time is over" : "taken back";
  if (existsSync(p.normal)) {
    const manifest = republishUpdate({
      from: p.normal,
      out: path.join(input.home, "ota"),
      platform: input.platform,
      runtimeVersion: input.rv,
      privateKeyPem: readFileSync(input.key, "utf8"),
    });
    note(p, `${name}: ended (${why}); the last normal update is served again as ${manifest.id}`);
  } else if (readState(p)) {
    // Nothing was served before the preview: back to the JS built into the app.
    execFileSync(process.execPath, [
      path.join(TOOLS, "ota-publish.mjs"),
      "--rollback-to-embedded",
      "--platform",
      input.platform,
      "--runtime-version",
      input.rv,
      "--key",
      input.key,
      "--asset-base-url",
      path.posix.dirname(servedManifest(p.live).launchAsset.url),
      "--out",
      path.join(input.home, "ota"),
    ]);
    note(p, `${name}: ended (${why}); phones go back to the JS built into the app`);
  } else {
    throw new Error(`${name} is live but ${p.normal} is gone: publish the normal app again`);
  }
  clearPreview(p);
  process.stdout.write(`${HOW_IT_ARRIVES}\n`);
}

function installedCommit(home) {
  const file = path.join(home, "..", "app", "MANIFEST.json");
  if (!existsSync(file)) throw new Error(`no ${file}: give --installed <commit>`);
  return JSON.parse(readFileSync(file, "utf8")).daemon.split(" ").at(-1);
}

function loadTypescript(app) {
  return createRequire(path.join(app, "package.json"))("typescript");
}

/** Every check that needs no build. -> what a person still has to look at. */
function checkBranch({ input, wt, appPath, base, tip, builds }) {
  const app = path.join(wt, appPath);
  const merged = git(wt, ["rev-parse", "HEAD"]).trim();
  const files = git(wt, ["diff", "--no-renames", "--name-only", "-z", base, merged])
    .split("\0")
    .filter(Boolean);
  const changes = sortChanges(files);
  if (changes.app.length === 0) {
    throw new Refused(
      `nothing in ${input.branch} (${tip.slice(0, 7)}) changes the app on top of ${base.slice(0, 10)}`,
    );
  }
  if (!existsSync(path.join(app, "src/ota/preview-start.ts"))) {
    throw new Refused(`the app of ${base.slice(0, 10)} cannot show a preview's name yet`);
  }
  try {
    checkNativeMatch({ appDir: app, commit: merged, runtimeVersion: input.rv, builds });
  } catch (error) {
    throw new Refused(error.message);
  }
  const look = [];
  if (changes.daemon.length) {
    look.push(
      `it also changes what runs on the daemon, which stays at ${base.slice(0, 10)}. Check by hand that the app part works with that daemon and sends it nothing it does not know:${list(changes.daemon)}`,
    );
  }
  return { look, merged };
}

function lockLines(wt, commit) {
  return git(wt, ["show", `${commit}:paseo/pnpm-lock.yaml`])
    .split("\n")
    .filter((line) => /zustand|async-storage|persist-client/.test(line))
    .join("\n");
}

function checkStorage({ wt, appPath, base, merged }) {
  const ts = loadTypescript(path.join(wt, appPath));
  const risks = storageRisks({
    ts,
    before: sourcesAt(wt, base, appPath),
    after: sourcesAt(wt, merged, appPath),
  });
  if (lockLines(wt, base) !== lockLines(wt, merged)) {
    risks.push("pnpm-lock.yaml (a library that writes stored data)");
  }
  if (risks.length === 0) return [];
  return [
    `it may change what the app stores on the phone (drafts, unsent messages, saved hosts, sign-in, settings). Check by hand that the installed app can read everything this branch writes:${list(risks)}`,
  ];
}

/** The TestFlight app's developer team and Expo project, as the update served now (a preview too) has them. */
export function testFlightIds(manifest, rv) {
  if (!manifest || manifest.metadata?.rollbackToEmbedded) {
    throw new Refused(
      `no normal update for ${rv} is served yet, and a preview needs one first: send it (phone-update.sh <commit>), then the preview`,
    );
  }
  const config = manifest.extra?.expoClient;
  const teamId = config?.ios?.appleTeamId;
  const projectId = config?.extra?.eas?.projectId;
  const wrong = [];
  if (config?.ios?.bundleIdentifier !== BUNDLE_ID) wrong.push(`its bundle ID is not ${BUNDLE_ID}`);
  if (!/^[A-Z0-9]{10}$/.test(teamId ?? "")) wrong.push("no valid Apple team ID");
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(projectId ?? "")) {
    wrong.push("no valid Expo project ID");
  }
  if (wrong.length) {
    throw new Refused(`the update served for ${rv} cannot be built on: ${wrong.join("; ")}`);
  }
  return { teamId, projectId };
}

/** The build environment of the TestFlight app: its Expo config goes into the signed manifest. */
function buildEnv(app, ids) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(PASEO_|DINOBOT_HOME$|EXPO_PUBLIC_)/.test(name)) delete env[name];
  }
  return {
    ...env,
    PASEO_FLAVOUR: "public",
    APP_VARIANT: "production",
    PASEO_APNS_ENVIRONMENT: "production",
    PASEO_APP_GROUP: "1",
    PASEO_BUNDLE_ID: BUNDLE_ID,
    PASEO_WIDGET_BUNDLE_ID: `${BUNDLE_ID}.LiveActivity`,
    PASEO_APPLE_TEAM_ID: ids.teamId,
    PASEO_EAS_PROJECT_ID: ids.projectId,
    PASEO_OTA_CERT: path.join(app, "certs/ota-certificate.pem"),
    OTA_PREVIEW_SKIP_DEPS: "1",
  };
}

const DEPS_CMD =
  "cd paseo && CI=true LEFTHOOK=0 ELECTRON_SKIP_BINARY_DOWNLOAD=1 ../build/pnpm.sh install --frozen-lockfile && npm run build:app-deps";

function run(what, command, args, options) {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 1 << 28, ...options });
  if (result.status === 0) return;
  const tail = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim().split("\n").slice(-15);
  throw new Error(`${what} failed:\n  ${tail.join("\n  ")}`);
}

/** The daemon serves exactly this update, signed for the certificate in the app. */
async function checkServed(input, p, app) {
  const bytes = readFileSync(path.join(p.live, "manifest.json"));
  const sig = /sig="([^"]+)"/.exec(readFileSync(path.join(p.live, "manifest.sig"), "utf8"))?.[1];
  const certificate = readFileSync(path.join(app, "certs/ota-certificate.pem"));
  if (!verify("sha256", bytes, createPublicKey(certificate), Buffer.from(sig ?? "", "base64"))) {
    throw new Error("the signing key does not belong to the app's certificate");
  }
  const response = await fetch(`${input.url}/api/ota/manifest`, {
    headers: {
      "expo-platform": input.platform,
      "expo-runtime-version": input.rv,
      "expo-protocol-version": "1",
    },
  });
  const { id } = JSON.parse(bytes.toString("utf8"));
  if (response.status !== 200 || !(await response.text()).includes(id)) {
    throw new Error(`${input.url} does not serve ${id} (HTTP ${response.status})`);
  }
  return id;
}

/** Keep the normal update and set the 48-hour end, publish, and undo both when that fails. */
async function publishPreview({ input, wt, app, name, ids }) {
  const p = places(input);
  const replacing = livePreview(p);
  const before = replacing ? readState(p) : null;
  if (replacing && !before) throw new Error(`${replacing} is live without a record: end it first`);
  if (!replacing) {
    clearPreview(p);
    mkdirSync(p.dir, { recursive: true });
    if (servedManifest(p.live)) cpSync(p.live, p.normal, { recursive: true });
  }
  const endsAt = new Date(Date.now() + input.hours * 3_600_000);
  const state = { name, endsAt: endsAt.toISOString() };
  const undo = () => {
    if (livePreview(p) !== replacing) return endPreview(input);
    if (!before) return clearPreview(p);
    writeFileSync(p.state, JSON.stringify(before));
    return setTimer(p, input, new Date(before.endsAt));
  };
  try {
    writeFileSync(p.state, JSON.stringify(state));
    setTimer(p, input, endsAt);
    const args = ["--preview", name, "--app-dir", app, "--runtime-version", input.rv];
    args.push("--key", input.key, "--paseo-home", input.home, "--daemon-url", input.url);
    run("export and publish", path.join(TOOLS, "ota-preview.sh"), args, {
      env: buildEnv(app, ids),
      cwd: wt,
    });
    const id = await checkServed(input, p, app);
    const how = input.checked ? `; checked by hand: ${input.checked}` : "";
    note(
      p,
      `${name}: live for ${input.rv} as ${id} until ${state.endsAt}${replacing ? `, in place of ${replacing}` : ""}${how}`,
    );
  } catch (error) {
    note(p, `${name}: not published: ${error.message.replace(/\s+/g, " ")}`);
    undo();
    throw error;
  }
  process.stdout.write(`${HOW_IT_ARRIVES}\n`);
}

async function preview(input) {
  if (input.platform !== "ios") throw new Error("previews are for iOS builds only");
  const ids = testFlightIds(servedManifest(places(input).live), input.rv);
  const { root: repo, prefix: appPath } = locateApp(path.join(TOOLS, ".."));
  const builds = JSON.parse(readFileSync(path.join(TOOLS, "..", "ota-builds.json"), "utf8"));
  const commit = (ref) =>
    gitOrNull(repo, ["rev-parse", "--verify", "-q", `${ref}^{commit}`])?.trim();
  const installed = input.installed ?? installedCommit(input.home);
  const base = commit(installed);
  if (!base)
    throw new Error(`the installed commit ${installed} is not in ${repo} (git fetch first)`);
  const tip = commit(`refs/remotes/origin/${input.branch}`) ?? commit(input.branch);
  if (!tip) throw new Error(`no branch ${input.branch} in ${repo} (git fetch first)`);

  const wt = mkdtempSync(path.join(process.env.OTA_PREVIEW_WORK ?? tmpdir(), "ota-unmerged."));
  try {
    git(repo, ["worktree", "add", "-q", "--detach", wt, base]);
    const me = ["-c", "user.name=ota-preview", "-c", "user.email=ota-preview@localhost"];
    me.push("-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false");
    if (gitOrNull(wt, [...me, "merge", "-q", "--no-ff", "-m", `preview ${tip}`, tip]) === null) {
      const files = git(wt, ["diff", "--name-only", "--diff-filter=U"]).split("\n").filter(Boolean);
      throw new Refused(
        `it does not merge onto ${base.slice(0, 10)}, the commit that is installed; bring the branch up to date first:${list(files)}`,
      );
    }
    const checked = checkBranch({ input, wt, appPath, base, tip, builds });
    run("dependencies", "bash", ["-c", process.env.OTA_PREVIEW_DEPS_CMD ?? DEPS_CMD], { cwd: wt });
    const look = [...checked.look, ...checkStorage({ wt, appPath, base, merged: checked.merged })];
    if (look.length && !input.checked) {
      throw new Refused(
        `${look.join("\n")}\nWhen that is checked: the same command with --checked "<what was checked, by whom>"`,
      );
    }
    const name = `${input.branch} ${tip.slice(0, 7)}`;
    if (input.checkOnly) {
      process.stdout.write(`ota-preview: ${name} can go to ${input.rv} (nothing published)\n`);
      return;
    }
    await publishPreview({ input, wt, app: path.join(wt, appPath), name, ids });
  } finally {
    gitOrNull(repo, ["worktree", "remove", "--force", wt]);
    rmSync(wt, { recursive: true, force: true });
  }
}

function status(input) {
  const p = places(input);
  const name = livePreview(p);
  const state = readState(p);
  process.stdout.write(name ? `preview ${name} is live until ${state?.endsAt}\n` : "no preview\n");
}

function afterNormalPublish(input) {
  const p = places(input);
  const state = readState(p);
  // The timer stays: when it fires it finds no preview and clears up. If this publish is undone and
  // the preview is live again, the timer still ends it.
  if (state) note(p, `${state.name}: replaced by a normal update`);
}

async function main() {
  const { values } = parseArgs({
    options: {
      unmerged: { type: "string" },
      "end-preview": { type: "boolean" },
      "preview-status": { type: "boolean" },
      "after-normal-publish": { type: "boolean" },
      expired: { type: "boolean", default: false },
      "check-only": { type: "boolean", default: false },
      checked: { type: "string" },
      installed: { type: "string" },
      hours: { type: "string", default: String(MAX_HOURS) },
      key: { type: "string" },
      "paseo-home": { type: "string" },
      "daemon-url": { type: "string" },
      "runtime-version": { type: "string" },
      platform: { type: "string", default: "ios" },
    },
  });
  const need = ["paseo-home", "runtime-version"];
  if (values.unmerged) need.push("key", "daemon-url");
  if (values["end-preview"]) need.push("key");
  for (const name of need) if (!values[name]) throw new Error(`--${name} is required`);
  const hours = Number(values.hours);
  if (!(hours > 0 && hours <= MAX_HOURS)) throw new Error(`--hours is at most ${MAX_HOURS}`);
  const input = {
    branch: values.unmerged?.replace(/^origin\//, ""),
    key: values.key && path.resolve(values.key),
    home: path.resolve(values["paseo-home"]),
    url: values["daemon-url"]?.replace(/\/$/, ""),
    rv: values["runtime-version"],
    platform: values.platform,
    installed: values.installed,
    checked: values.checked?.trim().replace(/\s+/g, " "),
    checkOnly: values["check-only"],
    expired: values.expired,
    hours,
  };
  if (values["end-preview"]) {
    try {
      endPreview(input);
    } catch (error) {
      note(places(input), `preview NOT ended: ${error.message}`);
      throw error;
    }
  } else if (values["preview-status"]) status(input);
  else if (values["after-normal-publish"]) afterNormalPublish(input);
  else if (input.branch) await preview(input);
  else throw new Error("--unmerged <branch>, --end-preview or --preview-status");
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  main().catch((error) => {
    const refused = error instanceof Refused;
    process.stderr.write(`ota-preview: ${refused ? "REFUSED" : "FAILED"}: ${error.message}\n`);
    process.exitCode = refused ? 3 : 1;
  });
}
