import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, rmSync, watch, type FSWatcher } from "node:fs";
import { dirname, join } from "node:path";
import {
  normalizeLoopbackToLocalhost,
  parseConnectionUri,
} from "@getpaseo/protocol/daemon-endpoints";
import { writePrivateFileAtomicSync } from "./private-files.js";
import { secretFilePath } from "./secret-files.js";

const FILE_NAME = "local-credential";

function credentialPath(home: string): string {
  return secretFilePath(home, FILE_NAME);
}

export interface LocalCredential {
  readonly token: string;
  /** Stops watching and removes the file, if it still holds this daemon's token. */
  withdraw(): void;
}

/**
 * Writes this daemon's token for local programs, and keeps it there: when the file is removed or
 * replaced while the daemon runs, the same token is written back. The token is only ever written
 * from memory, never read from the file, so changing the file lets nobody in.
 */
export function publishLocalCredential(
  home: string,
  onError: (error: unknown) => void = () => {},
): LocalCredential {
  const token = randomBytes(32).toString("base64url");
  // Resolved once: with the file gone, a symlink in PASEO_HOME no longer leads to its folder.
  const target = credentialPath(home);
  const write = () => writePrivateFileAtomicSync(target, `${token}\n`);
  const isOurs = () => readToken(target) === token;
  write();
  let watcher: FSWatcher | null = null;
  try {
    watcher = watch(dirname(target), { persistent: false }, (_event, name) => {
      if ((name !== null && name !== FILE_NAME) || isOurs()) return;
      try {
        write();
      } catch (error) {
        onError(error);
      }
    });
    watcher.on("error", onError);
  } catch (error) {
    onError(error);
  }
  return {
    token,
    withdraw() {
      watcher?.close();
      if (isOurs()) rmSync(target, { force: true });
    },
  };
}

function readToken(file: string): string | null {
  try {
    const token = readFileSync(file, "utf8").trim();
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
  } catch {
    return null;
  }
}

export function readLocalCredential(home: string): string | null {
  return readToken(credentialPath(home));
}

export function matchesLocalCredential(expected: string, candidate: string): boolean {
  const actual = Buffer.from(candidate);
  const reference = Buffer.from(expected);
  return actual.length === reference.length && timingSafeEqual(actual, reference);
}

function normalizeTarget(target: string): string | null {
  try {
    const trimmed = target.trim();
    if (trimmed.startsWith("tcp://")) {
      const parsed = parseConnectionUri(trimmed);
      const endpoint = parsed.isIpv6
        ? `[${parsed.host}]:${parsed.port}`
        : `${parsed.host}:${parsed.port}`;
      return normalizeLoopbackToLocalhost(endpoint);
    }
    if (trimmed.startsWith("unix://") || trimmed.startsWith("pipe://")) return trimmed;
    if (trimmed.startsWith("/")) return `unix://${trimmed}`;
    if (trimmed.startsWith("\\\\.\\pipe\\")) return `pipe://${trimmed}`;
    if (/^\d+$/.test(trimmed)) return `localhost:${trimmed}`;
    return normalizeLoopbackToLocalhost(trimmed);
  } catch {
    return null;
  }
}

export function readLocalCredentialForTarget(home: string, target: string): string | null {
  try {
    const lock = JSON.parse(readFileSync(join(home, "paseo.pid"), "utf8")) as {
      listen?: unknown;
    };
    if (typeof lock.listen !== "string") return null;
    const selected = normalizeTarget(target);
    const listening = normalizeTarget(lock.listen);
    if (!selected || !listening || selected !== listening) return null;
    return readLocalCredential(home);
  } catch {
    return null;
  }
}
