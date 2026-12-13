#!/usr/bin/env node
// Moves the packs out of a staged release (R2/R4): node build/split-packs.mjs <stage> <outDir>
//
// For each pack in lib/packs.json that is not kept in core, its app paths leave <stage> and become
// <outDir>/<stage name>-pack-<name>.tar.zst (one top folder, as the core tarball, so the same
// unpack with --strip-components=1 works) plus a .sha256 file. <stage>/MANIFEST.json gets
// `packs` ({name: {file, sha256, bytes, size}} or {core: true}) and `corePacks`, so the core
// tarball's signature covers every pack's checksum (lib/packs.mjs checks a download against it).
//
// Kept in core: build/sources.json `corePacks`, or CORE_PACKS (comma list; "all" = every pack, the
// layout before packs; "" = none). The rollback for a pack that misbehaves on demand is to put it
// back in core here and cut a release.
//
// Pack archives are reproducible where tar is GNU tar (sorted, fixed owner and time): a pack whose
// files did not change between two releases has the same sha256, and `dinobot update` copies it
// from the installed app instead of downloading it again.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { constants as zc, createZstdCompress } from "node:zlib";

const HERE = dirname(dirname(fileURLToPath(import.meta.url)));
const DEFS = JSON.parse(readFileSync(join(HERE, "lib", "packs.json"), "utf8")).packs;

/** The packs kept in the core tarball: CORE_PACKS when set, else build/sources.json corePacks. */
export function corePacks(env = process.env, sources = JSON.parse(readFileSync(join(HERE, "build", "sources.json"), "utf8"))) {
  const raw = env.CORE_PACKS !== undefined ? env.CORE_PACKS.split(",") : (sources.corePacks ?? []);
  const list = raw.map((s) => String(s).trim()).filter(Boolean);
  if (list.includes("all")) return Object.keys(DEFS);
  const unknown = list.filter((n) => !DEFS[n]);
  if (unknown.length) throw new Error(`unknown pack in corePacks/CORE_PACKS: ${unknown.join(", ")} (packs: ${Object.keys(DEFS).join(", ")})`);
  return list;
}

function packPaths(appDir, name) {
  const out = [];
  for (const rel of DEFS[name].paths) {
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

function duBytes(p) {
  const st = statSync(p, { throwIfNoEntry: false });
  if (!st) return 0;
  if (!st.isDirectory()) return st.size;
  return readdirSync(p).reduce((n, e) => n + duBytes(join(p, e)), 0);
}

const gnuTar = () => /GNU tar/.test(spawnSync("tar", ["--version"], { encoding: "utf8" }).stdout ?? "");
const hasZstd = () => spawnSync("zstd", ["--version"]).status === 0;

async function sha256(path) {
  const h = createHash("sha256");
  await pipeline(createReadStream(path), h);
  return h.digest("hex");
}

/** tar of `dir` (as its own top folder) to zstd -19 --long=27: the zstd program when there, else Node's. */
async function tarZst(parent, top, out) {
  const flags = gnuTar() ? ["--sort=name", "--owner=0", "--group=0", "--numeric-owner", "--mtime=@946684800"] : [];
  if (hasZstd()) {
    // -T1: the same bytes on every builder (zstd's output depends on the worker count only across 0/1).
    // Async (the packs compress side by side: 74 s one after another on a CI runner, RS1).
    const { spawn } = await import("node:child_process");
    const sh = spawn("sh", ["-c", `tar ${flags.join(" ")} -C "$1" -cf - "$2" | zstd -q -19 --long=27 -T1 -o "$3" && zstd -q -t "$3"`, "sh", parent, top, out], { stdio: "inherit" });
    const code = await new Promise((res) => sh.on("close", (c) => res(c)));
    if (code !== 0) throw new Error(`packing ${out} failed`);
    return;
  }
  const { spawn } = await import("node:child_process");
  const tar = spawn("tar", [...flags, "-C", parent, "-cf", "-", top], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise((res) => tar.on("close", (c) => res(c)));
  await pipeline(tar.stdout, createZstdCompress({ params: { [zc.ZSTD_c_compressionLevel]: 19, [zc.ZSTD_c_windowLog]: 27, [zc.ZSTD_c_enableLongDistanceMatching]: 1 } }), createWriteStream(out));
  if ((await exited) !== 0) throw new Error(`tar for ${out} failed`);
}

export async function splitPacks(stage, outDir, { env = process.env, log = console.log } = {}) {
  const name = basename(stage);
  const keep = corePacks(env);
  const manifestPath = join(stage, "MANIFEST.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const packs = {};
  const jobs = [];
  for (const pack of Object.keys(DEFS)) {
    if (keep.includes(pack)) {
      packs[pack] = { core: true };
      continue;
    }
    const paths = packPaths(stage, pack);
    if (!paths.length) throw new Error(`pack ${pack}: none of its paths (${DEFS[pack].paths.join(", ")}) is in ${stage}`);
    const top = `${name}-pack-${pack}`;
    const work = join(outDir, `.${top}.work`);
    rmSync(work, { recursive: true, force: true });
    const size = paths.reduce((n, rel) => n + duBytes(join(stage, rel)), 0);
    for (const rel of paths) {
      mkdirSync(dirname(join(work, top, rel)), { recursive: true });
      renameSync(join(stage, rel), join(work, top, rel));
    }
    const file = `${top}.tar.zst`;
    const out = join(outDir, file);
    rmSync(out, { force: true });
    packs[pack] = null; // keeps lib/packs.json's order in the MANIFEST
    // Each pack is its own single-threaded zstd (-T1: the same bytes on every builder), so they
    // run at once: the same files, a quarter of the wait.
    jobs.push((async () => {
      await tarZst(work, top, out);
      rmSync(work, { recursive: true, force: true });
      const sum = await sha256(out);
      writeFileSync(`${out}.sha256`, `${sum}  ${file}\n`);
      const bytes = statSync(out).size;
      packs[pack] = { file, sha256: sum, bytes, size };
      log(`pack     ${file}: ${(bytes / 1048576).toFixed(1)} MB (${(size / 1048576).toFixed(0)} MB unpacked: ${paths.join(" ")})`);
    })());
  }
  // allSettled first: no pack's work folder is left half-written when another one fails.
  const done = await Promise.allSettled(jobs);
  const bad = done.find((r) => r.status === "rejected");
  if (bad) throw bad.reason;
  manifest.packs = packs;
  manifest.corePacks = keep;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return packs;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [stage, outDir] = process.argv.slice(2);
  if (!stage || !outDir) {
    console.error("usage: split-packs.mjs <stage> <outDir>");
    process.exit(2);
  }
  await splitPacks(stage, outDir).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
