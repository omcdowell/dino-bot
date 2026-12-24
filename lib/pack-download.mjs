// Resumable, checksummed downloads of one release file ("pack"): the core tarball today; the engine,
// voice and compiler packs later (R4 uses the same call with its own name, URL and sha256).
//
//   downloadPack({ url, dest, sha256, progress }) -> { path, sha256, resumed, bytes }
//
// - The bytes go to <dest>.part; <dest>.part.json says which file they are of ({url, sha256}). A .part
//   left by a run that lost its network is resumed with an HTTP Range request (curl -C -) when it is
//   of the same file; a .part of another release (a different sha256) is thrown away up front
//   instead of being finished and then failing its checksum.
// - Flaky networks (hotel Wi-Fi, dbnet report): a short connect timeout growing on each try, a stalled
//   transfer (<1 KB/s for 30 s) dropped, up to 6 tries, each resuming; a refused resume (no byte
//   ranges, or the file changed: HTTP 416/4xx) starts again from 0 once.
// - Done = the whole file's sha256 equals `sha256` (when given): then <dest>.part becomes <dest>. A
//   resumed file that does not match is downloaded once more from 0; a fresh one that does not match
//   throws ChecksumError (nothing is left behind).
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createZstdDecompress } from "node:zlib";
import { progressBar, termSize, tuiMode } from "./tui.mjs";
import { run, startProgram } from "./util.mjs";

/** curl flags: https only, TLS 1.2+, no downgrade on redirects (plain http only for loopback tests). */
export const curlSafe = (url) => (/^https:/i.test(url) ? ["--proto", "=https", "--tlsv1.2"] : []);

export async function sha256File(path) {
  const h = createHash("sha256");
  await pipeline(createReadStream(path), h);
  return h.digest("hex");
}

// curl first (as install.sh): Node 24's fetch can die on an uncatchable internal assertion when
// a server closes the connection early (seen with python's http.server).
export async function hasCurl() {
  return (await run("curl", ["--version"])).code === 0;
}

/** Total bytes from a curl -D file: the last response's Content-Range total (resumed) or Content-Length. */
export function headerTotal(text) {
  const last = String(text ?? "").split(/^(?=HTTP\/)/m).pop();
  const range = /^content-range:\s*bytes [^/]*\/(\d+)/im.exec(last);
  const len = /^content-length:\s*(\d+)/im.exec(last);
  return Number(range?.[1] ?? len?.[1] ?? 0) || null;
}

/** "Downloading  [#####---------------]  25%  32/128 MB" (no total: "Downloading  32 MB"). */
export function progressLine(got, total) {
  const mb = (n) => Math.floor(n / 1048576);
  if (!total) return `Downloading  ${mb(got)} MB`;
  const pc = Math.min(100, Math.floor((got * 100) / total));
  const h = Math.floor(pc / 5);
  return `Downloading  [${"#".repeat(h)}${"-".repeat(20 - h)}] ${String(pc).padStart(3)}%  ${mb(got)}/${mb(total)} MB`;
}

/** Progress of `dest` while it grows: one redrawn line at a terminal, else a line each quarter. -> stop(). */
function progressTicker(dest, hdr, out = process.stdout) {
  const tty = Boolean(out.isTTY);
  let q = 25;
  let shown = false;
  const tick = () => {
    let got = 0;
    try {
      got = statSync(dest).size;
    } catch {}
    let total = null;
    try {
      total = headerTotal(readFileSync(hdr, "utf8"));
    } catch {}
    if (tty && tuiMode(out).rich) {
      out.write(`\r\u001b[K${progressBar(got, total, termSize(out).cols, tuiMode(out).color)}`);
      shown = true;
    } else if (tty) {
      out.write(`\r${progressLine(got, total)}   `);
      shown = true;
    } else if (total && (got * 100) / total >= q && got < total) {
      out.write(`${progressLine(got, total)}\n`);
      q = (Math.floor((got * 100) / total / 25) + 1) * 25;
    }
  };
  const timer = setInterval(tick, 500);
  return () => {
    clearInterval(timer);
    if (shown) {
      tick();
      out.write("\n");
    }
  };
}

/**
 * Downloads `url` to `dest` as it is (curl, resuming `dest` when it has bytes; see the top of this file).
 * No checksum here: downloadPack is the checked route; this one is for small files (signatures).
 */
export async function download(url, dest, { progress = false } = {}) {
  if (await hasCurl()) {
    const hdr = `${dest}.hdr`;
    const stop = progress ? progressTicker(dest, hdr) : () => {};
    let fresh = false;
    try {
      for (let attempt = 1; ; attempt++) {
        const resume = existsSync(dest) && statSync(dest).size > 0;
        const r = await run("curl", ["-fsSL", ...curlSafe(url), "--connect-timeout", String(attempt * 5), "--speed-limit", "1024", "--speed-time", "30", ...(resume ? ["-C", "-"] : []), "-D", hdr, "-o", dest, url], { timeout: 30 * 60_000 });
        if (r.code === 0) return;
        const why = r.stderr.trim().split("\n").pop() || `curl exit ${r.code}`;
        if ([22, 33, 36].includes(r.code)) {
          if (!resume || fresh) throw new Error(why);
          fresh = true;
          rmSync(dest, { force: true });
        } else if (attempt >= 6) throw new Error(why);
        await new Promise((res) => setTimeout(res, 1000));
      }
    } finally {
      stop();
      rmSync(hdr, { force: true });
    }
  }
  // No curl: fetch, with a Range request when there are bytes already.
  const have = existsSync(dest) ? statSync(dest).size : 0;
  const r = await fetch(url, have ? { headers: { Range: `bytes=${have}-` } } : {});
  if (r.status === 416 && have) {
    rmSync(dest, { force: true });
    return download(url, dest, { progress });
  }
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  await pipeline(Readable.fromWeb(r.body), createWriteStream(dest, r.status === 206 ? { flags: "a" } : {}));
}

export class ChecksumError extends Error {
  constructor(want, got) {
    super(`checksum mismatch (want ${want.slice(0, 12)}, got ${got.slice(0, 12)})`);
    this.want = want;
    this.got = got;
  }
}

/** Downloads one pack to `dest`, resumable and checked against `sha256` (see the top of this file). */
export async function downloadPack({ url, dest, sha256 = null, progress = false }) {
  const part = `${dest}.part`;
  const meta = `${part}.json`;
  let prev = null;
  try {
    prev = JSON.parse(readFileSync(meta, "utf8"));
  } catch {}
  // A .part of another file (another release): no use resuming it.
  if (existsSync(part) && (!prev || (sha256 && prev.sha256 && prev.sha256 !== sha256))) rmSync(part, { force: true });
  let resumed = existsSync(part) && statSync(part).size > 0;
  writeFileSync(meta, JSON.stringify({ url, sha256 }));
  for (;;) {
    await download(url, part, { progress });
    const got = await sha256File(part);
    if (!sha256 || got === sha256) {
      renameSync(part, dest);
      rmSync(meta, { force: true });
      return { path: dest, sha256: got, resumed, bytes: statSync(dest).size };
    }
    rmSync(part, { force: true });
    if (resumed) {
      resumed = false;
      continue;
    }
    rmSync(meta, { force: true });
    throw new ChecksumError(sha256, got);
  }
}

/** Unpacks a .tar.zst with Node's own zstd (no zstd program needed) into `dest`. {code, stderr} like run(). */
export async function untarZst(file, dest) {
  const tar = startProgram("tar", ["-xmf", "-", "-C", dest, "--strip-components=1"], { stdio: ["pipe", "ignore", "pipe"] });
  let stderr = "";
  tar.stderr.on("data", (d) => (stderr += d));
  tar.on("error", (e) => (stderr += e.message));
  const exited = new Promise((resolve) => tar.on("close", (code) => resolve(code ?? 1)));
  try {
    await pipeline(createReadStream(file), createZstdDecompress(), tar.stdin);
  } catch (e) {
    // tar reads to the end-of-archive marker and exits; its stdin can then close before the
    // pipeline sees 'finish' (Premature close, or EPIPE): about 1 unpack in 13 under load, an
    // update refused although every file was written. tar's own verdict decides then (it already
    // checked the whole archive, and the .tar.zst's checksum and signature were checked before).
    // A zstd decode error is a different error and still fails.
    if (e?.code === "ERR_STREAM_PREMATURE_CLOSE" || e?.code === "EPIPE") {
      const code = await exited;
      if (code === 0 || (code < 0 && stderr)) return { code, stderr }; // < 0: tar did not start, stderr says why
    }
    tar.kill();
    await exited;
    return { code: 1, stderr: `zstd: ${e.message}` };
  }
  return { code: await exited, stderr };
}
