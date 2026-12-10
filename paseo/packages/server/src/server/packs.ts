import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

/**
 * Packs: parts of a DinoBot install fetched the first time they are needed (compiler, voice, image,
 * pi). The installer's `dinobot pack add <name>` downloads one, checks it against the signed release
 * manifest and unpacks it into the app folder, at the same paths the modules had in the full
 * install, so `require` finds them with no other change. PASEO_PACK_COMMAND names that command; it is
 * unset outside a DinoBot install (dev checkouts have every module), and then a missing module stays
 * the plain "Cannot find module" error.
 */
export class PackUnavailableError extends Error {
  constructor(
    public readonly pack: string,
    reason: string,
  ) {
    super(`The ${pack} pack is not installed (${reason})`);
    this.name = "PackUnavailableError";
  }
}

const requireFromHere = createRequire(import.meta.url);

/**
 * Whether package `name` is on disk in a node_modules folder the daemon resolves from. It looks at
 * the disk and never asks Node's resolver: once `require.resolve`/`import` has missed a package,
 * Node remembers the miss for the life of the process, so a pack unpacked after such a probe could
 * not be loaded until the daemon restarted.
 */
export function hasPackage(name: string, from: string[] | null = null): boolean {
  const dirs = from ?? requireFromHere.resolve.paths(name) ?? [];
  return dirs.some((dir) => existsSync(path.join(dir, name, "package.json")));
}

export interface EnsurePackOptions {
  /** True once the pack's modules are present. */
  present: () => boolean;
  env?: NodeJS.ProcessEnv;
  /** How long the download may take (default 15 minutes). */
  timeoutMs?: number;
}

const inflight = new Map<string, Promise<void>>();

/**
 * Makes sure pack `name` is installed, downloading it once if not. Concurrent callers share one
 * download; a failed download is retried by the next caller.
 */
export function ensurePack(name: string, options: EnsurePackOptions): Promise<void> {
  if (options.present()) return Promise.resolve();
  const running = inflight.get(name);
  if (running) return running;
  const started = runPackAdd(name, options).finally(() => inflight.delete(name));
  inflight.set(name, started);
  return started;
}

function runPackAdd(name: string, options: EnsurePackOptions): Promise<void> {
  const env = options.env ?? process.env;
  const command = env.PASEO_PACK_COMMAND;
  if (!command) {
    return Promise.reject(new PackUnavailableError(name, "no pack command in this install"));
  }
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, ["pack", "add", name, "--quiet"], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-2000);
    });
    const timer = setTimeout(() => child.kill(), options.timeoutMs ?? 15 * 60_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new PackUnavailableError(name, error.message));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0 && options.present()) {
        resolve();
        return;
      }
      const why = stderr.trim().split("\n").pop() || `exit ${signal ?? code}`;
      reject(new PackUnavailableError(name, why));
    });
  });
}
