import { compare, compareSync, hashSync } from "bcryptjs";
import { timingSafeEqual } from "node:crypto";
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { RequestHandler } from "express";
import {
  DIRECT_E2EE_REQUIRED_MESSAGE,
  directE2eePolicyFromEnv,
  isSameMachineRequest,
  trustLoopbackFromEnv,
} from "./direct-e2ee.js";
import { matchesLocalCredential } from "./local-credential.js";

export const DAEMON_PASSWORD_BCRYPT_COST = 12;

export interface DaemonAuthConfig {
  password?: string;
  localCredential?: () => string | null;
}

export interface BearerAuthRejectContext {
  path: string;
  method: string;
  hasToken: boolean;
}

interface BearerValidationInput {
  password: string | undefined;
  token: string | null;
}

export async function isBearerTokenValidAsync(input: BearerValidationInput): Promise<boolean> {
  if (!input.password) {
    return true;
  }
  if (input.token === null) {
    return false;
  }

  return compare(input.token, input.password);
}

export function hashDaemonPassword(password: string): string {
  return hashSync(password, DAEMON_PASSWORD_BCRYPT_COST);
}

/** Where the daemon keeps the bcrypt hash of PASEO_PASSWORD between starts (mode 600). */
export const DAEMON_PASSWORD_HASH_FILE = "daemon-password-hash" as const;

/**
 * The bcrypt hash of a PASEO_PASSWORD from the environment, the same one at every start while
 * the password stays the same (RU1). A fresh salt at every start changed the hash, and session
 * tokens are bound to the hash, so every restart or update signed paired phones out. One bcrypt
 * compare against the kept hash costs what hashing anew did. A changed password gets a new hash
 * (and so ends every session token). If the file cannot be read or written, a fresh hash is used.
 */
export function stableDaemonPasswordHash(password: string, hashFile: string): string {
  try {
    const kept = readFileSync(hashFile, "utf8").trim();
    if (kept.startsWith("$2") && compareSync(password, kept)) return kept;
  } catch {
    // No kept hash yet (or unreadable): hash anew below.
  }
  const hash = hashDaemonPassword(password);
  const tmp = `${hashFile}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${hash}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, hashFile);
  } catch {
    rmSync(tmp, { force: true });
  }
  return hash;
}

export function extractHttpBearerToken(value: string | undefined): string | null {
  if (!value) {
    return null;
  }
  const [scheme, ...tokenParts] = value.trim().split(/\s+/);
  if (scheme !== "Bearer" || tokenParts.length !== 1) {
    return null;
  }
  return tokenParts[0] ?? null;
}

export function extractWsBearerProtocol(value: string | undefined): string | null {
  if (!value) {
    return null;
  }

  for (const protocol of value.split(",")) {
    const trimmed = protocol.trim();
    const segments = trimmed.split(".");
    if (segments[0] === "paseo" && segments[1] === "bearer" && segments.length >= 3) {
      return trimmed;
    }
  }

  return null;
}

export function extractWsBearerToken(protocol: string | null): string | null {
  if (!protocol) {
    return null;
  }
  const segments = protocol.split(".");
  if (segments[0] !== "paseo" || segments[1] !== "bearer" || segments.length < 3) {
    return null;
  }
  return segments.slice(2).join(".");
}

/**
 * PASEO_DIRECT_E2EE=required: plain HTTP from another machine gets 426 before the password is
 * looked at. Mounted ahead of the password check and every route behind it, so a route added
 * later is covered without naming it here. Only liveness and CORS preflight are let through.
 *
 * With PASEO_TRUST_LOOPBACK=false a loopback peer may be another machine, so it must present one
 * of `localProofs`: secrets that only this user's processes on this machine can hold.
 */
export function createRequireEncryptedConnectionMiddleware(input: {
  localProofs: () => ReadonlyArray<string | null>;
}): RequestHandler {
  return (req, res, next) => {
    if (
      req.method === "OPTIONS" ||
      req.path === "/api/health" ||
      directE2eePolicyFromEnv() !== "required" ||
      isSameMachineRequest(req, { trustLoopback: trustLoopbackFromEnv() })
    ) {
      next();
      return;
    }
    const token = extractHttpBearerToken(req.header("authorization"));
    const isLocalProcess =
      token !== null &&
      isSameMachineRequest(req) &&
      input.localProofs().some((proof) => proof !== null && matchesLocalCredential(proof, token));
    if (isLocalProcess) {
      next();
      return;
    }
    res.status(426).json({ error: DIRECT_E2EE_REQUIRED_MESSAGE });
  };
}

export function createRequireBearerMiddleware(
  auth: DaemonAuthConfig | undefined,
  onReject?: (context: BearerAuthRejectContext) => void,
): RequestHandler {
  const password = auth?.password;
  return (req, res, next) => {
    if (!password || shouldBypassBearerAuth(req.method, req.path)) {
      next();
      return;
    }

    void (async () => {
      try {
        const token = extractHttpBearerToken(req.header("authorization"));
        const localCredential = req.path === "/api/status" ? auth?.localCredential?.() : null;
        const isLocal =
          localCredential !== null &&
          localCredential !== undefined &&
          token !== null &&
          matchesLocalCredential(localCredential, token);
        if (!isLocal && !(await isBearerTokenValidAsync({ password, token }))) {
          onReject?.({
            path: req.path,
            method: req.method,
            hasToken: token !== null,
          });
          res.status(401).json({ error: "Unauthorized" });
          return;
        }

        next();
      } catch (error) {
        next(error);
      }
    })();
  };
}

const SELF_AUTHENTICATING_ROUTES = new Set(["/api/files/download", "/mcp/agents"]);

function isBearerFreeRoute(path: string): boolean {
  return path === "/api/health" || SELF_AUTHENTICATING_ROUTES.has(path);
}

export function shouldBypassBearerAuth(method: string, path: string): boolean {
  if (method === "OPTIONS") {
    return true;
  }
  return isBearerFreeRoute(path);
}

/**
 * Authorizes a request to the Agent MCP endpoint (/mcp/agents), which is exempt
 * from the global daemon-password middleware. Accepts either the per-daemon-run
 * capability token the daemon injects into its own agents' configs and MCP
 * client, or a valid daemon-password bearer (so existing password-authenticated
 * callers keep working). When no daemon password is configured the endpoint is
 * open, matching the global middleware's behavior.
 */
export async function isAgentMcpRequestAuthorized(input: {
  password: string | undefined;
  capabilityToken: string | null;
  authorizationHeader: string | undefined;
}): Promise<boolean> {
  if (!input.password) {
    return true;
  }
  const token = extractHttpBearerToken(input.authorizationHeader);
  if (input.capabilityToken !== null && token !== null) {
    // Constant-time compare; length-guard first because timingSafeEqual throws
    // on differing buffer lengths.
    const provided = Buffer.from(token);
    const expected = Buffer.from(input.capabilityToken);
    if (provided.length === expected.length && timingSafeEqual(provided, expected)) {
      return true;
    }
  }
  return isBearerTokenValidAsync({ password: input.password, token });
}
