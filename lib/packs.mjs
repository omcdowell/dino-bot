// Packs (R2/R4): parts of the app folder that ship as their own release file and are fetched when
// first needed, so the core download stays small. lib/packs.json lists them (pi, compiler, voice,
// image) and the app paths each one holds. The release build (build/split-packs.mjs) moves those
// paths out of the core tarball into <id>-<os>-<arch>-pack-<name>.tar.zst and writes each pack's
// file name and sha256 into the core tarball's MANIFEST.json, so the core's signature covers every
// pack. A pack in `corePacks` (build/sources.json, or CORE_PACKS at build time) stays in core.
//
//   dinobot pack [list]          what is installed, what is fetched on demand
//   dinobot pack add <name>      download, check (sha256 from MANIFEST.json), unpack into the app
//
// A pack unpacks into the app folder at the paths it had in a full install, so nothing that loads
// it changes: the daemon's require() finds typescript/esbuild/sherpa/heic-decode, the pi wrapper
// finds app/pi. app/packs.json records what was added. `dinobot update` carries the added packs
// over to the new version (copied when the pack is unchanged, else downloaded), and
// `dinobot rollback` restores them with the rest of the previous app.
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { platform } from "./detect.mjs";
import { ChecksumError, downloadPack, sha256File, untarZst } from "./pack-download.mjs";
import { DOWNLOAD_BASE_URL, PRODUCT_ID, readJson, writeJson } from "./util.mjs";

const DEFS = readJson(new URL("./packs.json", import.meta.url).pathname, { packs: {} }).packs;
export const PACK_NAMES = Object.keys(DEFS);

export function packDef(name) {
  return DEFS[name] ?? null;
}

/** The release file of pack `name`: <id>-<os>-<arch>-pack-<name>.tar.zst. */
export function packFileName(name, p = platform()) {
  return `${PRODUCT_ID}-${p.os}-${p.arch}-pack-${name}.tar.zst`;
}

/** The app paths a pack holds (a trailing * matches by prefix), as they exist in `appDir`. */
export function packPaths(appDir, name) {
  const out = [];
  for (const rel of packDef(name)?.paths ?? []) {
    if (!rel.endsWith("*")) {
      if (existsSync(join(appDir, rel))) out.push(rel);
      continue;
    }
    const dir = dirname(rel);
    const prefix = rel.slice(dir.length + 1, -1);
    let entries = [];
    try {
      entries = readdirSync(join(appDir, dir));
    } catch {}
    for (const e of entries.sort()) if (e.startsWith(prefix)) out.push(join(dir, e));
  }
  return [...new Set(out)];
}

/**
 * What the app's MANIFEST.json says about each pack: {core: true} (inside the core tarball) or
 * {core: false, file, sha256, bytes}. A MANIFEST from before packs has every pack in core.
 */
export function manifestPacks(appDir) {
  const m = readJson(join(appDir, "MANIFEST.json"), {}) ?? {};
  const out = {};
  for (const name of PACK_NAMES) out[name] = m.packs?.[name] ?? { core: true };
  return out;
}

const addedFile = (appDir) => join(appDir, "packs.json");
/** Packs added to this app after install: {name: {sha256, addedAt}}. */
export function addedPacks(appDir) {
  return readJson(addedFile(appDir), {}) ?? {};
}

/** "core" | "added" | "missing" for each pack. */
export function packStatus(appDir) {
  const m = manifestPacks(appDir);
  const added = addedPacks(appDir);
  const out = {};
  for (const name of PACK_NAMES) {
    if (m[name].core) out[name] = "core";
    else if (added[name]?.sha256 === m[name].sha256 && packPaths(appDir, name).length) out[name] = "added";
    else out[name] = "missing";
  }
  return out;
}

export function packInstalled(appDir, name) {
  return packStatus(appDir)[name] !== "missing";
}

/**
 * Where pack files come from: beside the core tarball. DINOBOT_PACK_BASE_URL, else the host the
 * install came from (DINOBOT_BASE_URL / state.downloadBaseUrl; file:// is a local folder), else the
 * GitHub release of THIS version (never "latest": a newer release's pack would not match the
 * installed MANIFEST).
 */
export function packBaseUrl({ appDir, env = process.env, savedBaseUrl = null }) {
  const base = env.DINOBOT_PACK_BASE_URL || env.DINOBOT_BASE_URL || savedBaseUrl;
  if (base) return base.replace(/\/$/, "");
  const version = readJson(join(appDir, "MANIFEST.json"), {})?.version;
  if (version && /\/latest\/download\/?$/.test(DOWNLOAD_BASE_URL)) return DOWNLOAD_BASE_URL.replace(/\/latest\/download\/?$/, `/download/v${version}`);
  return DOWNLOAD_BASE_URL.replace(/\/$/, "");
}

/** One holder per pack at a time (the daemon, the pi wrapper and the CLI can all ask at once). */
async function withLock(lockDir, fn, { waitMs = 20 * 60_000 } = {}) {
  mkdirSync(dirname(lockDir), { recursive: true });
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      mkdirSync(lockDir);
      writeFileSync(join(lockDir, "pid"), String(process.pid));
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let pid = 0;
      try {
        pid = Number(readJson(join(lockDir, "pid"), 0));
      } catch {}
      let alive = false;
      if (pid) {
        try {
          process.kill(pid, 0);
          alive = true;
        } catch (err) {
          alive = err.code === "EPERM";
        }
      } else {
        // No pid yet: a holder between mkdir and write. Stale only when old.
        try {
          alive = Date.now() - statSync(lockDir).mtimeMs < 60_000;
        } catch {}
      }
      if (!alive) {
        rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > until) throw new Error(`another process holds ${lockDir}`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

/** Moves the pack's paths from an unpacked `fromDir` into `appDir` (each path replaced whole). */
function placePaths(fromDir, appDir, paths) {
  for (const rel of paths) {
    const dest = join(appDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    rmSync(dest, { recursive: true, force: true });
    renameSync(join(fromDir, rel), dest);
  }
}

function recordAdded(appDir, name, sha256) {
  const added = addedPacks(appDir);
  added[name] = { sha256, addedAt: new Date().toISOString() };
  writeJson(addedFile(appDir), added);
}

/** Unpacks the pack file `file` (already checked) into `appDir` and records it. -> {paths}. */
export async function unpackPack(file, appDir, name, sha256) {
  const tmp = join(appDir, `.pack-${name}.tmp`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  try {
    const un = await untarZst(file, tmp);
    if (un.code !== 0) throw new Error(`could not unpack ${file}: ${un.stderr.trim().slice(0, 200)}`);
    const paths = packPaths(tmp, name);
    if (!paths.length) throw new Error(`${file} holds none of the ${name} pack's paths`);
    placePaths(tmp, appDir, paths);
    recordAdded(appDir, name, sha256);
    return { paths };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Downloads pack `name` for the app in `appDir` (checked against its MANIFEST) to `dlDir`. -> path. */
export async function fetchPack({ appDir, name, dlDir, baseUrl, progress = false }) {
  const m = manifestPacks(appDir)[name];
  if (!m || m.core) throw new Error(`${name} is not a separate pack in this version`);
  mkdirSync(dlDir, { recursive: true });
  const dest = join(dlDir, m.file);
  const src = `${baseUrl}/${m.file}`;
  if (src.startsWith("file://") || !/^[a-z]+:\/\//i.test(src)) {
    const path = src.replace(/^file:\/\//, "");
    const got = await sha256File(path);
    if (got !== m.sha256) throw new ChecksumError(m.sha256, got);
    cpSync(path, dest);
    return dest;
  }
  if (!/^https:\/\//i.test(src) && !/^http:\/\/(127\.0\.0\.1|localhost)([:/]|$)/i.test(src)) throw new Error(`refusing ${src}: packs download over https only`);
  return (await downloadPack({ url: src, dest, sha256: m.sha256, progress })).path;
}

/**
 * `dinobot pack add <name>`: download, check and unpack one pack into the installed app, then run
 * its set-up step (pi: DinoBot's pi dir links). Already there: nothing to do. -> {ok, status, why?}.
 */
export async function addPack(L, name, { env = process.env, progress = false, say = () => {}, afterAdd = null } = {}) {
  if (!packDef(name)) return { ok: false, why: `no pack named ${name} (packs: ${PACK_NAMES.join(", ")})` };
  return withLock(join(L.root, "download", `pack-${name}.lock`), async () => {
    const status = packStatus(L.app)[name];
    if (status !== "missing") return { ok: true, status };
    const m = manifestPacks(L.app)[name];
    const state = readJson(L.state, {}) ?? {};
    const baseUrl = packBaseUrl({ appDir: L.app, env, savedBaseUrl: state.downloadBaseUrl });
    say(`Downloading the ${packDef(name).label} pack (${Math.ceil((m.bytes ?? 0) / 1048576)} MB)...`);
    const dl = join(L.root, "download");
    let file;
    try {
      file = await fetchPack({ appDir: L.app, name, dlDir: dl, baseUrl, progress });
    } catch (e) {
      return { ok: false, why: e instanceof ChecksumError ? `checksum mismatch (want ${e.want.slice(0, 12)}, got ${e.got.slice(0, 12)})` : `download failed: ${e.message}` };
    }
    try {
      await unpackPack(file, L.app, name, m.sha256);
    } catch (e) {
      return { ok: false, why: e.message };
    } finally {
      rmSync(file, { force: true });
    }
    if (afterAdd) await afterAdd(name);
    say(`Added the ${packDef(name).label} pack.`);
    return { ok: true, status: "added" };
  });
}

/**
 * `dinobot update`: the packs added to `oldApp` go into `nextApp` too. Unchanged (same sha256 in
 * both MANIFESTs): copied over, no download. Changed: downloaded for the new version from
 * `baseUrl`. A pack now in the new version's core needs nothing. An old app from before packs
 * (everything in core) counts as having every pack whose files it has, so an update never takes
 * away what an install had. -> {ok, carried: [{name, how}], why?}.
 */
export async function carryPacks({ oldApp, nextApp, dlDir, baseUrl, progress = false }) {
  const oldManifest = manifestPacks(oldApp);
  const oldStatus = packStatus(oldApp);
  const nextManifest = manifestPacks(nextApp);
  const carried = [];
  for (const name of PACK_NAMES) {
    const had = oldStatus[name] === "added" || (oldStatus[name] === "core" && packPaths(oldApp, name).length > 0);
    if (!had || nextManifest[name].core) continue;
    const want = nextManifest[name].sha256;
    if (!oldManifest[name].core && oldManifest[name].sha256 === want) {
      const paths = packPaths(oldApp, name);
      for (const rel of paths) {
        mkdirSync(dirname(join(nextApp, rel)), { recursive: true });
        cpSync(join(oldApp, rel), join(nextApp, rel), { recursive: true, verbatimSymlinks: true });
      }
      recordAdded(nextApp, name, want);
      carried.push({ name, how: "copied" });
      continue;
    }
    try {
      const file = await fetchPack({ appDir: nextApp, name, dlDir, baseUrl, progress });
      try {
        await unpackPack(file, nextApp, name, want);
      } finally {
        rmSync(file, { force: true });
      }
      carried.push({ name, how: "downloaded" });
    } catch (e) {
      return { ok: false, carried, why: `${name} pack: ${e instanceof ChecksumError ? "checksum mismatch" : e.message}` };
    }
  }
  return { ok: true, carried };
}

/** Lines for `dinobot pack list`. */
export function packListLines(appDir) {
  const st = packStatus(appDir);
  const m = manifestPacks(appDir);
  return PACK_NAMES.map((name) => {
    const d = packDef(name);
    const where = st[name] === "core" ? "in core" : st[name] === "added" ? "added" : `on demand (${Math.ceil((m[name].bytes ?? 0) / 1048576)} MB)`;
    return `${name.padEnd(9)} ${where.padEnd(22)} ${d.why}`;
  });
}

/**
 * The pi pack, added when this install lacks it, then pi's set-up (DinoBot's pi dir links, the
 * optchat links). For code that loads pi's modules itself (the terminal sign-in); the pi wrapper
 * does the same with `dinobot pack add pi`. Throws when it cannot be added.
 */
export async function ensurePiPack(L, { say = () => {}, env = process.env } = {}) {
  if (packInstalled(L.app, "pi")) return;
  const r = await addPack(L, "pi", { env, say, afterAdd: (n) => packSetup(L, n) });
  if (!r.ok) throw new Error(`Could not add the pi engine pack: ${r.why}`);
}

/** What setup does for a pack's files once they are in the app (pi: its dir links and optchat's). */
export async function packSetup(L, name) {
  if (name !== "pi") return;
  const { writePiSetup } = await import("./config.mjs");
  const { linkOptchatPeers } = await import("./importer.mjs");
  writePiSetup(L);
  linkOptchatPeers(L);
}
