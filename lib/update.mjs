// `dinobot update`: compare the release's checksum with the installed one (up to date: nothing is
// downloaded), else fetch the newest tarball (progress line; resumes after a dropped connection),
// verify it, wait until no bot is mid-turn (`bot-restart wait-idle`: the same check as every other
// restart; --now skips it), swap it in, run the NEW version's post-update step (lib/post-update.mjs),
// restart the daemon, and roll back if that step fails or the new daemon does not become ready.
// Claude Code bots on the Agent SDK (the default) live in the daemon, so its restart ends their sessions and
// each starts afresh on the new version with its next message. On the TUI rollback (DINOBOT_CC_RUNTIME=tui) their
// TUIs (herdr cc-<bot>) are not closed here: the bots plugin restarts each one that runs older bot code once it
// is idle (plugins/bots/server/cc/launch.ts ensure); ccBotsAfterUpdate says which. Config,
// password, bots, memories and sign-ins are untouched (they live outside ~/.<id>/app). The herdr
// server is not restarted (that would end running workers): a new herdr binary is used from the
// next `stop`/`start` or reboot.
//
//   dinobot update [--check] [--now] [--tarball FILE | --url URL] [--verify=cosign] [--keep-app-old]
//
// The previous version is kept as ~/.<id>/previous.tar.zst (+ previous.json) for `dinobot rollback`
// (lib/rollback.mjs), not as a whole second app folder; --keep-app-old (DINOBOT_KEEP_APP_OLD=1)
// keeps the old app.old folder instead, for one release.
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { constants as zc, createZstdCompress } from "node:zlib";
import { ChecksumError, curlSafe, download, downloadPack, hasCurl, sha256File, untarZst } from "./pack-download.mjs";
export { untarZst } from "./pack-download.mjs";
import { probeHostFor, readEnvFile } from "./config.mjs";
import { desktopAppHint, macDesktopAppVersion } from "./desktop-app.mjs";
import { ensurePathLink } from "./path-link.mjs";
import { describeDrift, pairingDrift, pairingIdentity } from "./pairing-identity.mjs";
import { platform } from "./detect.mjs";
import { carryPacks } from "./packs.mjs";
import { postUpdate } from "./post-update.mjs";
import { waitForReady } from "./ready.mjs";
import { ensureCosign, SIGNING, signingRequired, verifyMode, verifySignature, verifySigstore } from "./signature.mjs";
import { startServices } from "./service.mjs";
import { makeSay, tuiMode } from "./tui.mjs";
import { DOWNLOAD_BASE_URL, fmt, PRODUCT, PRODUCT_ID, readJson, RELEASE_REPO, run, refusal, startProgram, Timer, VERSION, writeJson } from "./util.mjs";
import { setting } from "./settings.mjs";

/** The release asset: .tar.gz, or .tar.zst (same tree, smaller; Node unpacks it, no zstd needed). */
export function tarballName(p = platform(), format = "gz") {
  return `${PRODUCT_ID}-${p.os}-${p.arch}.tar.${format === "zst" ? "zst" : "gz"}`;
}

/**
 * Where to get the tarball: flag, env, then the host the install came from, then the release.
 * `format` (state.tarballFormat: what install.sh downloaded) picks .tar.zst or .tar.gz from a release.
 */
export function updateSource({ tarball, url, env = process.env, p = platform(), savedBaseUrl = null, format = "gz" }) {
  if (tarball) return { kind: "file", src: tarball };
  if (url) return { kind: "url", src: url };
  if (env.DINOBOT_TARBALL) return { kind: /^https?:/.test(env.DINOBOT_TARBALL) ? "url" : "file", src: env.DINOBOT_TARBALL };
  // The host the install came from (DINOBOT_BASE_URL at install time); file:// is a local stand-in.
  const base = env.DINOBOT_BASE_URL || savedBaseUrl;
  if (base) {
    const src = `${base.replace(/\/$/, "")}/${tarballName(p, format)}`;
    return src.startsWith("file://") ? { kind: "file", src: src.slice("file://".length) } : { kind: "url", src };
  }
  // The GitHub release: the latest, or DINOBOT_RELEASE=<tag>.
  const rel = env.DINOBOT_RELEASE && env.DINOBOT_RELEASE !== "latest" ? DOWNLOAD_BASE_URL.replace(/\/latest\/download\/?$/, `/download/${env.DINOBOT_RELEASE}`) : DOWNLOAD_BASE_URL;
  return { kind: "url", src: `${rel.replace(/\/$/, "")}/${tarballName(p, format)}` };
}

/** Why a download URL is refused: plain http is allowed only to this computer (tests), as in install.sh. */
export function insecureUrlProblem(url) {
  if (/^https:\/\//i.test(url)) return null;
  if (/^http:\/\/(127\.0\.0\.1|localhost)([:/]|$)/i.test(url)) return null;
  return `Refusing ${url}: updates download over https only.`;
}
export { headerTotal, progressLine } from "./pack-download.mjs";

/** The text at url, or null. A 404 sets notFound.at (an unpublished release says so plainly). */
async function fetchText(url, notFound = {}) {
  if (await hasCurl()) {
    const r = await run("curl", ["-fsSL", ...curlSafe(url), "--connect-timeout", "5", "--retry", "3", "--retry-delay", "1", "--max-time", "15", url], { timeout: 90_000 });
    if (r.code !== 0 && /error: 404\b/.test(r.stderr)) notFound.at = url;
    return r.code === 0 ? r.stdout.trim() : null;
  }
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (r.status === 404) notFound.at = url;
    return r.ok ? (await r.text()).trim() : null;
  } catch {
    return null;
  }
}

function readTextOrNull(path) {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return null;
  }
}

// Plain lines, or at a terminal the rich look (tui.mjs: readable column, ~ paths, ✓ for done).
const say = makeSay();
const RICH = tuiMode().rich;


/**
 * The release signature next to the download, <source>.sigstore.json, checked by `mode`
 * (signature.mjs verifyMode): "sigstore" = Sigstore's JavaScript library on this Node (no download
 * but Sigstore's trust data; offline = refused); "cosign" = the pinned cosign (--verify=cosign, kept
 * for one release). {ok, tool} or {ok:false, why}. `deps.trustedRoot` (tests): no TUF fetch.
 */
async function checkSignature(L, source, file, env, mode = "sigstore", cfg = SIGNING, deps = {}) {
  const fetched = [];
  const sigFor = async (suffix) => {
    const dest = `${file}${suffix}`;
    rmSync(dest, { force: true });
    fetched.push(dest);
    try {
      if (source.kind === "url") await download(`${source.src}${suffix}`, dest);
      else if (existsSync(`${source.src}${suffix}`)) await pipeline(createReadStream(`${source.src}${suffix}`), createWriteStream(dest));
      else return null;
      return dest;
    } catch {
      rmSync(dest, { force: true }); // missing: refused by the check
      return null;
    }
  };
  try {
    const bundle = await sigFor(cfg.bundleSuffix);
    if (mode === "sigstore") return { ...(await verifySigstore({ file, bundle, L, cfg, deps })), tool: "sigstore" };
    const cosign = await ensureCosign(L, { p: platform(), env });
    if (!cosign.path) return { ok: false, why: cosign.why };
    return { ...(await verifySignature({ file, bundle, cosign: cosign.path, L, env })), tool: "cosign" };
  } finally {
    for (const f of fetched) rmSync(f, { force: true });
  }
}

/** Where the previous version is kept: an archive of its app folder and what it was. */
export function previousPaths(L) {
  return { archive: join(L.root, "previous.tar.zst"), meta: join(L.root, "previous.json") };
}

/**
 * Packs the app folder `dir` into previous.tar.zst (zstd level 3: 460 MB in ~14 s, 132 MB; level 6 took 36 s for 122 MB.
 * Node's own zstd, so no zstd program is needed; its multi-threaded mode fails in Node 24)
 * and writes previous.json ({version, built, tarballSha256, tarballFormat, archiveSha256, bytes, keptAt}).
 * Written to .part files first, so a crash leaves the earlier previous.* as it was. {ok, archive} or {ok:false, why}.
 */
export async function packPrevious(L, dir, info) {
  const { archive, meta } = previousPaths(L);
  const part = `${archive}.part`;
  rmSync(part, { force: true });
  const tar = startProgram("tar", ["-cf", "-", "-C", dirname(dir), basename(dir)], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  tar.stderr.on("data", (d) => (stderr += d));
  tar.on("error", (e) => (stderr += e.message));
  const exited = new Promise((resolve) => tar.on("close", (code) => resolve(code ?? 1)));
  try {
    await pipeline(tar.stdout, createZstdCompress({ params: { [zc.ZSTD_c_compressionLevel]: 3 } }), createWriteStream(part, { mode: 0o600 }));
  } catch (e) {
    rmSync(part, { force: true });
    return { ok: false, why: e.message };
  }
  const code = await exited;
  if (code !== 0) {
    rmSync(part, { force: true });
    return { ok: false, why: stderr.trim().split("\n").pop() || `tar exit ${code}` };
  }
  const archiveSha256 = await sha256File(part);
  writeJson(`${meta}.part`, { ...info, archiveSha256, bytes: statSync(part).size, keptAt: new Date().toISOString() }, 0o600);
  renameSync(part, archive);
  renameSync(`${meta}.part`, meta);
  return { ok: true, archive };
}

/** Up to date: `update` keeps (or repairs) ~/.local/bin/dinobot; says so only when something needs the user. */
function keepPathLink(L, env) {
  const r = ensurePathLink(L, { env });
  if (r.status === "created" || r.status === "repaired") say(`Linked ${r.link} -> ${r.target}.`);
  if (r.note) say(RICH ? r.shortNote : r.note);
  return r;
}

/** Bytes in a folder (files and links as they are; links not followed). */
export function dirBytes(dir) {
  let n = 0;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) n += dirBytes(p);
    else
      try {
        n += lstatSync(p).size;
      } catch {}
  }
  return n;
}

/** Free bytes for this user on the disk holding `dir`, or null when it cannot be told. */
function freeBytes(dir) {
  try {
    const s = statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

/**
 * What an update needs free before it starts: the download (up to 256 MB) and the unpacked app next to the current
 * one (as big as it, plus a fifth for growth). The current app and app.old stay until the swap.
 */
export function spaceNeeded(appBytes) {
  return Math.ceil(appBytes * 1.2) + 256 * 1048576;
}

/** How long an update waits for bots to finish their turns (as bot-restart's default). */
export const IDLE_TIMEOUT = "20m";

/**
 * `bot-restart wait-idle` (plugins/bots/bot-restart/cli.ts): the one idle check, shared with every other restart.
 * Its "busy now" lines go to the terminal; -> {code, result} (code 0 idle, 3 refused in a bot's session, 4 another
 * bot-restart runs, 5 still busy at the timeout; 127 not found).
 */
export function botRestartWaitIdle(L, env) {
  const bin = join(L.bin, "bot-restart");
  if (!existsSync(bin)) return Promise.resolve({ code: 127, result: null, why: `no ${bin}` });
  return new Promise((resolve) => {
    const child = startProgram(bin, ["wait-idle", "--timeout", IDLE_TIMEOUT], { env, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("error", (e) => resolve({ code: 127, result: null, why: e.message }));
    child.on("close", (code) => {
      let result = null;
      try {
        result = JSON.parse(out.trim().split("\n").pop() || "null");
      } catch {}
      resolve({ code: code ?? 1, result });
    });
  });
}

/**
 * The update's last word on Claude Code bots, by the daemon's runtime (DINOBOT_CC_RUNTIME in its env file, else this
 * process's; default sdk, as plugins/bots/server/cc/launch.ts ccRuntimeFor and doctor's claudeRuntimeCheck).
 */
export function ccBotsAfterUpdate(newVersion, runtime) {
  return String(runtime ?? "").trim().toLowerCase() === "tui"
    ? `Claude Code bots start their terminals again on ${newVersion} as soon as each is idle (their chats are kept).`
    : `Claude Code bots run on ${newVersion} from their next message (their chats are kept).`;
}

/** The version in an app folder (its product.json), or null. */
export const appVersion = (app) => readJson(join(app, "installer", "lib", "product.json"), {})?.version ?? null;

/**
 * The post-update step with the code now in L.app: the new version's own (a child process with its
 * Node), or this process's for an app without it (an older release, or putting one back).
 */
export async function runPostUpdate(L, env, { inProcess = false, quiet = false } = {}) {
  if (inProcess || !existsSync(join(L.app, "installer", "lib", "post-update.mjs"))) {
    return postUpdate(L, { env, say: quiet ? () => {} : say }).catch((e) => ({ ok: false, why: e.message }));
  }
  let why = null;
  const code = await new Promise((resolve) => {
    const child = startProgram(L.node, ["--experimental-transform-types", "--no-warnings", join(L.app, "installer", "lib", "cli.mjs"), "post-update"], {
      env: { ...env, HOME: L.home, DINOBOT_HOME: L.root },
      stdio: ["ignore", "inherit", "inherit"],
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    child.on("error", (e) => {
      why = e.message;
    });
    child.on("close", (c) => {
      clearTimeout(timer);
      resolve(c ?? 1);
    });
  });
  return code === 0 ? { ok: true } : { ok: false, why: why ?? `exit ${code}` };
}

/** Restarts the daemon only. -> null, or why it could not be started: after a swap the caller must still put the other version back. */
export async function restartDaemon(start, L, mode) {
  try {
    await start(L, mode, { herdr: false, restart: true });
    return null;
  } catch (e) {
    return e.message;
  }
}

/**
 * `deps` (tests): startServices, waitForReady, desktopAppVersion, daemonUp, waitIdle, freeBytes, appBytes. `now`: restart
 * without waiting for bots to finish their turns. Returns {ok, changed?, rolledBack?, ...}.
 */
export async function update(L, { check = false, now = false, tarball, url, verify = null, keepAppOld = false, env = process.env } = {}, deps = {}) {
  const start = deps.startServices ?? startServices;
  const ready_ = deps.waitForReady ?? waitForReady;
  const waitIdle = deps.waitIdle ?? (() => botRestartWaitIdle(L, env));
  // Whether the daemon answers now (a quick probe): a stopped daemon has no turns to wait for.
  const daemonUp = deps.daemonUp ?? (async () => (await ready_({ port: state.port, host: probeHostFor(readEnvFile(L.envFile).PASEO_LISTEN), timeoutMs: 3000 })).ready);
  const state = readJson(L.state);
  if (!state) {
    say(`Not set up yet: run the ${PRODUCT} installer first.`);
    return { ok: false };
  }
  let mode;
  try {
    mode = verifyMode(env, verify);
  } catch (e) {
    say(`${e.message}; nothing changed.`);
    return { ok: false };
  }
  // The full app.old copy instead of previous.tar.zst (the pre-R5 path, kept for one release).
  const keepOld = keepAppOld || setting("update.keepAppOld", { ...env, DINOBOT_HOME: L.root, HOME: L.home });
  const timer = new Timer();
  // The phone stays paired only if the daemon keeps its key, server id, address, password and
  // session-token key (RU1): taken now, checked before the restart and again once it is up.
  const identityBefore = pairingIdentity({ paseoHome: L.paseoHome, envFile: L.envFile });
  const format = state.tarballFormat === "zst" ? "zst" : "gz";
  let source = updateSource({ tarball, url, env, savedBaseUrl: state.downloadBaseUrl, format });
  const oldManifest = readJson(join(L.app, "MANIFEST.json"), {});
  const oldVersion = appVersion(L.app) ?? VERSION;
  const insecure = source.kind === "url" ? insecureUrlProblem(source.src) : null;
  if (insecure) {
    say(insecure);
    return { ok: false };
  }
  // Fail closed: the checksum is required (URL: <url>.sha256 from the same release; file: a .sha256
  // beside it). DINOBOT_ALLOW_UNVERIFIED=1 is for local development builds only.
  let notFound = {};
  const readSha = (s) => (s.kind === "url" ? fetchText(`${s.src}.sha256`, notFound) : readTextOrNull(`${s.src}.sha256`));
  let shaText = await readSha(source);
  // A release without the .tar.zst (older ones): its .tar.gz.
  if (!shaText && format === "zst" && !tarball && !url && !env.DINOBOT_TARBALL) {
    source = updateSource({ tarball, url, env, savedBaseUrl: state.downloadBaseUrl, format: "gz" });
    notFound = {};
    shaText = await readSha(source);
  }
  const wantSha = shaText?.split(/\s+/)[0] || null;
  if (!wantSha && notFound.at && env.DINOBOT_ALLOW_UNVERIFIED !== "1") {
    say(`No release has been published yet at ${dirname(source.src)} (or it has no ${basename(source.src)} for this computer; HTTP 404). Nothing changed.`);
    return { ok: false, noRelease: true };
  }

  if (check) {
    if (!wantSha) say(`Could not read ${source.src}.sha256; cannot tell if an update is out.`);
    else if (wantSha === state.tarballSha256) say(`${PRODUCT} ${oldVersion} is up to date.`, "ok");
    else say(`An update is available. Run: ${PRODUCT_ID} update`);
    return { ok: Boolean(wantSha), available: Boolean(wantSha && wantSha !== state.tarballSha256) };
  }
  // Up to date: the release's checksum is the installed one, so nothing is downloaded (this used
  // to fetch the whole 100-140 MB tarball first, minutes on slow Wi-Fi, to say the same).
  if (wantSha && wantSha === state.tarballSha256) {
    say(`${PRODUCT} ${oldVersion} is already up to date.`, "ok");
    keepPathLink(L, env);
    return { ok: true, changed: false };
  }

  if (!wantSha && env.DINOBOT_ALLOW_UNVERIFIED !== "1") {
    say(`Could not get the checksum (${source.src}.sha256), so the update cannot be verified. Nothing changed.`);
    return { ok: false };
  }

  // 0. Room on the disk, before anything is downloaded: a disk filling up mid-unpack fails late and leaves pieces.
  const free = (deps.freeBytes ?? freeBytes)(L.root);
  const need = spaceNeeded((deps.appBytes ?? dirBytes)(L.app));
  if (free !== null && free < need) {
    const mb = (n) => `${Math.ceil(n / 1048576)} MB`;
    // (app.old: left by an update before previous.tar.zst, or --keep-app-old)
    const oldBytes = existsSync(join(L.root, "app.old")) ? (deps.appBytes ?? dirBytes)(join(L.root, "app.old")) : 0;
    say(`Not enough free disk space for the update: it needs about ${mb(need)} in ${L.root}, and ${mb(free)} is free. Nothing changed.${oldBytes ? ` Removing the previous version (${join(L.root, "app.old")}) frees ${mb(oldBytes)}.` : ""}`);
    return { ok: false, noSpace: { need, free } };
  }

  // 1. Download (or copy) and verify.
  const dl = join(L.root, "download");
  mkdirSync(dl, { recursive: true });
  const zst = /\.zst$/.test(source.src);
  const file = join(dl, tarballName(platform(), zst ? "zst" : "gz"));
  if (RICH) {
    say(`Updating ${PRODUCT} ${oldVersion}`, "head");
    say("");
  }
  else say(`${PRODUCT} ${oldVersion}: downloading the update (${basename(source.src)})...`);
  let gotSha;
  if (source.kind === "url") {
    // Resumable and checked (pack-download.mjs): a .part of this same release is resumed with a Range
    // request; one of another release is dropped first; a resumed file that fails the checksum is
    // fetched once more from the start.
    try {
      gotSha = (await downloadPack({ url: source.src, dest: file, sha256: wantSha, progress: true })).sha256;
    } catch (e) {
      if (e instanceof ChecksumError) {
        say(`Checksum mismatch (want ${e.want.slice(0, 12)}, got ${e.got.slice(0, 12)}); nothing changed.`);
        return { ok: false };
      }
      say(`Download stopped (${e.cause?.code ?? e.message}); nothing changed. Run \`${PRODUCT_ID} update\` again: it carries on where it stopped.`);
      return { ok: false };
    }
  } else {
    try {
      await pipeline(createReadStream(source.src), createWriteStream(file));
    } catch (e) {
      rmSync(file, { force: true });
      say(`Could not copy ${source.src} (${e.code ?? e.message}); nothing changed.`);
      return { ok: false };
    }
    gotSha = await sha256File(file);
    if (wantSha && wantSha !== gotSha) {
      rmSync(file, { force: true });
      say(`Checksum mismatch (want ${wantSha.slice(0, 12)}, got ${gotSha.slice(0, 12)}); nothing changed.`);
      return { ok: false };
    }
  }
  if (gotSha === state.tarballSha256) {
    rmSync(file, { force: true });
    say(`${PRODUCT} ${oldVersion} is already up to date.`, "ok");
    keepPathLink(L, env);
    return { ok: true, changed: false };
  }
  // 1b. Signature, fail closed (lib/signing.json): the keyless Sigstore bundle <tarball>.sigstore.json,
  // checked with Sigstore's JavaScript library against our release workflow's identity;
  // --verify=cosign: the same bundle with the pinned cosign (one more release). No trust data
  // (offline) = refused, never skipped.
  if (signingRequired(env)) {
    const v = await checkSignature(L, source, file, env, mode, deps.signing ?? SIGNING, { trustedRoot: deps.trustedRoot });
    if (!v.ok) {
      rmSync(file, { force: true });
      say(`The update's signature could not be verified (${v.why}); nothing changed.`);
      return { ok: false, unsigned: true };
    }
  } else if (SIGNING.mode !== "off") say(RICH ? "! signature not checked (development build: DINOBOT_ALLOW_UNSIGNED)" : "WARNING: signature not checked (DINOBOT_ALLOW_UNSIGNED / DINOBOT_ALLOW_UNVERIFIED).", RICH ? "dim" : null);
  if (RICH) say(`Downloaded and checked${SIGNING.mode !== "off" && signingRequired(env) ? " (checksum and signature)" : ""}.`, "ok");
  else if (signingRequired(env)) say(`Signature OK (built and signed by ${(deps.signing ?? SIGNING).repo}'s release workflow; checked with ${mode === "cosign" ? "cosign" : "Sigstore"}).`);
  timer.mark("download + verify");

  // 2. Unpack next to the current app and check it runs.
  const next = join(L.root, "app.new");
  rmSync(next, { recursive: true, force: true });
  mkdirSync(next, { recursive: true });
  const un = zst ? await untarZst(file, next) : await run("tar", ["-xzf", file, "-C", next, "--strip-components=1"], { timeout: 300_000 });
  if (un.code !== 0 || !existsSync(join(next, "node", "bin", "node"))) {
    rmSync(next, { recursive: true, force: true });
    say(`Could not unpack the update (${un.stderr.trim().slice(0, 200) || "no Node inside"}); nothing changed.`);
    return { ok: false };
  }
  const probe = await run(join(next, "node", "bin", "node"), ["-v"]);
  if (probe.code !== 0) {
    rmSync(next, { recursive: true, force: true });
    say(`The update's Node does not run on this computer${refusal(probe) ? ` (${refusal(probe)})` : ""}; nothing changed.`);
    return { ok: false };
  }
  // 2a. Packs (lib/packs.mjs) this install has added go into the new app too: copied when
  // unchanged, else downloaded from beside the new tarball (checked against its signed MANIFEST).
  const packBase = env.DINOBOT_PACK_BASE_URL || dirname(source.src);
  const carried = await carryPacks({ oldApp: L.app, nextApp: next, dlDir: join(L.root, "download"), baseUrl: packBase, progress: true });
  if (!carried.ok) {
    rmSync(next, { recursive: true, force: true });
    rmSync(file, { force: true });
    say(`Could not get the new version's ${carried.why}; nothing changed. Run \`${PRODUCT_ID} update\` again.`);
    return { ok: false };
  }
  const newManifest = readJson(join(next, "MANIFEST.json"), {});
  const newVersion = appVersion(next) ?? "?";
  const herdrChanged = existsSync(join(L.app, "herdr", "herdr")) && existsSync(join(next, "herdr", "herdr")) && (await sha256File(join(L.app, "herdr", "herdr"))) !== (await sha256File(join(next, "herdr", "herdr")));
  timer.mark("unpack + check");

  // 2b. The restart ends every turn that runs: wait until no bot is mid-turn, with the same check as every other
  // restart (bot-restart wait-idle), before anything is swapped. Ctrl-C here leaves the installed version as it was.
  // A daemon that is not running has no turns. --now: restart at once.
  const giveUp = (why) => {
    rmSync(next, { recursive: true, force: true });
    rmSync(file, { force: true });
    say(`${why} Nothing changed.`);
  };
  if (now) say(`--now: restarting without waiting for bots; any bot mid-turn is cut off.`, RICH ? "dim" : null);
  else if (!(await daemonUp())) {
    say("The daemon is not running, so no bot is mid-turn.", RICH ? "dim" : null);
  } else {
    say(`Waiting until no bot is mid-turn, so the restart cuts no reply off (up to ${IDLE_TIMEOUT.replace("m", " minutes")}). Ctrl-C stops here and leaves ${oldVersion} as it is; \`${PRODUCT_ID} update --now\` restarts without waiting.`);
    const w = await waitIdle();
    if (w.code === 5) {
      giveUp(`Bots stayed mid-turn for ${IDLE_TIMEOUT.replace("m", " minutes")}${w.result?.error ? ` (${/still busy: ([^;]*)/.exec(w.result.error)?.[1] ?? w.result.error})` : ""}. Run \`${PRODUCT_ID} update\` again when they are done, or \`${PRODUCT_ID} update --now\`.`);
      return { ok: false, busy: true };
    }
    if (w.code === 3) {
      giveUp(`This runs inside a bot's own session, and the restart would end it. Run \`${PRODUCT_ID} update\` from a terminal.`);
      return { ok: false, refused: true };
    }
    if (w.code === 4) {
      giveUp(`Another restart (bot-restart) is running. Run \`${PRODUCT_ID} update\` again once it is done.`);
      return { ok: false, busy: true };
    }
    if (w.code !== 0) {
      giveUp(`Could not check whether a bot is mid-turn (${w.why ?? w.result?.error ?? `bot-restart exit ${w.code}`}). Run \`${PRODUCT_ID} update --now\` to restart anyway.`);
      return { ok: false, idleUnknown: true };
    }
    // The port answers but the daemon at our home does not run: something else is there, or a daemon that wait-idle
    // could not see. Not known to be idle.
    if (w.result?.daemon === "not running" && (await daemonUp())) {
      giveUp(`Could not check whether a bot is mid-turn (port ${state.port} answers, but no daemon runs in ${L.paseoHome}). Run \`${PRODUCT_ID} update --now\` to restart anyway.`);
      return { ok: false, idleUnknown: true };
    }
    if (RICH) say("No bot is mid-turn.", "ok");
    timer.mark("wait for idle bots");
  }

  // 3. Swap, then the NEW version's post-update step (wrappers, service files, link: same paths),
  // restart the daemon only. putBack(): the previous app and its files again (this process's code
  // is the previous version's, so it runs its own post-update step in-process).
  const old = join(L.root, "app.old");
  rmSync(old, { recursive: true, force: true });
  renameSync(L.app, old);
  renameSync(next, L.app);
  const putBack = async () => {
    rmSync(next, { recursive: true, force: true });
    renameSync(L.app, next);
    renameSync(old, L.app);
    await runPostUpdate(L, env, { inProcess: true, quiet: true });
    rmSync(next, { recursive: true, force: true });
  };
  const hook = await runPostUpdate(L, env);
  if (!hook.ok) {
    say(`The new version's setup step failed (${hook.why}); putting the previous version back. The daemon was not restarted; nothing changed.`);
    await putBack();
    return { ok: false, rolledBack: true, postUpdate: hook.why };
  }
  timer.mark("post-update (new version)");
  const driftBeforeRestart = pairingDrift(identityBefore, pairingIdentity({ paseoHome: L.paseoHome, envFile: L.envFile }));
  if (driftBeforeRestart.length) {
    say(`STOPPED before the restart: the update would change the ${describeDrift(driftBeforeRestart)}, and the phone would have to pair again. Putting the previous version back; the daemon was not restarted.`);
    await putBack();
    return { ok: false, pairingDrift: driftBeforeRestart };
  }
  const notStarted = await restartDaemon(start, L, state.serviceMode);
  const denv = readEnvFile(L.envFile);
  const ready = notStarted ? { ready: false } : await ready_({ port: state.port, host: probeHostFor(denv.PASEO_LISTEN), timeoutMs: 90_000 });
  timer.mark("restart daemon + ready");

  if (!ready.ready) {
    // 4. Roll back.
    say(`The new version did not start${notStarted ? ` (${notStarted})` : ""}; going back to the previous one.`);
    await putBack();
    const backNotStarted = await restartDaemon(start, L, state.serviceMode);
    const back = backNotStarted ? { ready: false } : await ready_({ port: state.port, host: probeHostFor(denv.PASEO_LISTEN), timeoutMs: 90_000 });
    timer.mark("rollback");
    say(back.ready ? "Rolled back; the previous version is running." : `Rolled back, but the daemon ${backNotStarted ? `could not be started (${backNotStarted})` : "is not answering"}: run \`${PRODUCT_ID} doctor\`.`);
    return { ok: false, rolledBack: true };
  }
  const driftAfterRestart = pairingDrift(identityBefore, pairingIdentity({ paseoHome: L.paseoHome, envFile: L.envFile }));
  if (driftAfterRestart.length) {
    // Never expected (the daemon only creates these when missing); say it loudly, keep the files.
    say(`WARNING: after the restart the ${describeDrift(driftAfterRestart)} changed; the phone may have to pair again. Run \`${PRODUCT_ID} doctor\` and keep ${old} for a rollback.`);
  }
  rmSync(file, { force: true });
  // 5. The previous version, for `dinobot rollback` (offline): one compressed archive instead of the
  // whole unpacked app.old (about a fifth of the size). --keep-app-old: the old full copy (one release).
  let kept = old;
  if (keepOld) rmSync(previousPaths(L).archive, { force: true });
  else {
    const prev = await packPrevious(L, old, { tarballSha256: state.tarballSha256 ?? null, tarballFormat: state.tarballFormat ?? null, version: oldVersion, built: oldManifest.built ?? null });
    if (prev.ok) {
      rmSync(old, { recursive: true, force: true });
      kept = prev.archive;
    } else say(`Could not keep the previous version as ${previousPaths(L).archive} (${prev.why}); it stays in ${old}.`, RICH ? "dim" : null);
  }
  timer.mark("keep previous");
  writeJson(L.state, { ...readJson(L.state), tarballSha256: gotSha, tarballFormat: zst ? "zst" : "gz", updatedAt: new Date().toISOString(), lastUpdate: timer.steps }, 0o600);
  const builds = oldVersion === newVersion ? ` (build ${oldManifest.built ?? "?"} -> ${newManifest.built ?? "?"})` : "";
  if (RICH) say("");
  say(`Updated ${PRODUCT} ${oldVersion} -> ${newVersion}${builds} in ${fmt(timer.elapsedMs)}. Your phone stays paired; nothing to do there.`, "ok");
  const desktopHint = desktopAppHint({
    product: PRODUCT,
    desktopVersion: (deps.desktopAppVersion ?? macDesktopAppVersion)({ product: PRODUCT, home: L.home }),
    newVersion,
    releaseRepo: RELEASE_REPO,
  });
  if (desktopHint) say(desktopHint);
  say(ccBotsAfterUpdate(newVersion, denv.DINOBOT_CC_RUNTIME ?? setting("engines.claudeCode.runtime", { ...env, DINOBOT_HOME: L.root, HOME: L.home })), "dim");
  if (herdrChanged) say(`herdr was updated too; running workers keep the old one until \`${PRODUCT_ID} stop && ${PRODUCT_ID} start\` (that ends running workers).`);
  say(kept === old ? `The previous version is kept in ${old} until the next update.` : `The previous version is kept in ${kept} until the next update; \`${PRODUCT_ID} rollback\` puts it back (no network needed).`, "dim");
  return { ok: true, changed: true, steps: timer.steps, ...(driftAfterRestart.length ? { pairingDrift: driftAfterRestart } : {}) };
}
