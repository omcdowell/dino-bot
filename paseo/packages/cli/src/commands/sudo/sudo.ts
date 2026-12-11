import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { DaemonTarget } from "../../utils/daemon-target.js";

/**
 * `paseo sudo -- <command>`: run one command as root with the password from the paired app.
 *
 *   paseo sudo  ->  sudo -k -A -- <command>   (SUDO_ASKPASS = bin/paseo-sudo-askpass)
 *   sudo        ->  paseo-sudo-askpass        (each time sudo wants the password; again after a
 *                                              wrong one)
 *   helper      ->  daemon sudo.ask.request   (local credential; the app shows a card)
 *   daemon      ->  helper                    (the password, once the user approves)
 *   helper      ->  sudo, on its stdout       (nowhere else)
 *
 * The password never passes through this process: only sudo and the helper it starts see it.
 * The helper's stderr (what an agent sees) says only "approved" or why not.
 */

/** Everything the askpass helper needs, in one variable (no password: there is none yet). */
export const SUDO_REQUEST_ENV = "PASEO_SUDO_REQUEST";
/** Node and the CLI entry the helper script runs (the same ones running `paseo sudo`). */
export const SUDO_NODE_ENV = "PASEO_SUDO_NODE";
export const SUDO_CLI_ENV = "PASEO_SUDO_CLI";

export interface SudoRequestEnv {
  runId: string;
  requester: string;
  argv: string[];
  cwd: string;
  reason: string | null;
  runAs: string | null;
  preserveEnv: boolean;
  target: DaemonTarget;
}

export interface SudoCommandInput {
  command: string[];
  reason?: string;
  from?: string;
  user?: string;
  preserveEnv?: boolean;
  target: DaemonTarget;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface SudoInvocation {
  args: string[];
  env: NodeJS.ProcessEnv;
}

const BIN_DIR = new URL("../../../bin/", import.meta.url);

export function askpassScriptPath(): string {
  return fileURLToPath(new URL("paseo-sudo-askpass", BIN_DIR));
}

export function cliEntryPath(): string {
  return fileURLToPath(new URL("paseo", BIN_DIR));
}

/** Who asks: --from, else the Paseo agent this runs in, else the Unix user. */
export function resolveRequester(from: string | undefined, env: NodeJS.ProcessEnv): string {
  const named = from?.trim();
  if (named) return named.slice(0, 200);
  const agentId = env.PASEO_AGENT_ID?.trim();
  if (agentId) return `agent:${agentId.slice(0, 12)}`;
  try {
    return userInfo().username;
  } catch {
    return "unknown";
  }
}

export function buildSudoInvocation(
  input: SudoCommandInput,
  paths: { askpass: string; node: string; cli: string },
  runId: string = randomUUID(),
): SudoInvocation {
  if (input.command.length === 0) throw new Error("Usage: paseo sudo [options] -- <command...>");
  const request: SudoRequestEnv = {
    runId,
    requester: resolveRequester(input.from, input.env),
    argv: input.command,
    cwd: input.cwd,
    reason: input.reason?.trim() ? input.reason.trim() : null,
    runAs: input.user?.trim() ? input.user.trim() : null,
    preserveEnv: input.preserveEnv === true,
    target: input.target,
  };
  const args = [
    "-k",
    "-A",
    ...(request.runAs ? ["-u", request.runAs] : []),
    ...(request.preserveEnv ? ["-E"] : []),
    "--",
    ...input.command,
  ];
  // The daemon refuses a helper with NODE_OPTIONS (code loaded into it would see the password);
  // sudo hands the askpass helper this environment.
  const { NODE_OPTIONS: _nodeOptions, ...env } = input.env;
  return {
    args,
    env: {
      ...env,
      SUDO_ASKPASS: paths.askpass,
      [SUDO_REQUEST_ENV]: JSON.stringify(request),
      [SUDO_NODE_ENV]: paths.node,
      [SUDO_CLI_ENV]: paths.cli,
    },
  };
}

export interface RunSudoDeps {
  /** Runs sudo with stdio inherited; resolves with its exit code. */
  run?: (args: string[], env: NodeJS.ProcessEnv) => Promise<number>;
  /** `sudo -k` afterwards. */
  forget?: (env: NodeJS.ProcessEnv) => void;
}

function runSudo(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn("sudo", args, { stdio: "inherit", env });
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  });
}

function forgetSudo(env: NodeJS.ProcessEnv): void {
  spawnSync("sudo", ["-k"], { stdio: "ignore", env });
}

export async function runSudoCommand(
  input: SudoCommandInput,
  deps: RunSudoDeps = {},
): Promise<number> {
  const invocation = buildSudoInvocation(input, {
    askpass: askpassScriptPath(),
    node: process.execPath,
    cli: cliEntryPath(),
  });
  try {
    return await (deps.run ?? runSudo)(invocation.args, invocation.env);
  } finally {
    // -k already keeps sudo from caching this password; drop any older cached one too.
    (deps.forget ?? forgetSudo)(input.env);
  }
}

export function parseSudoRequestEnv(raw: string | undefined): SudoRequestEnv {
  if (!raw) throw new Error("paseo sudo-askpass runs only under `paseo sudo`.");
  const value = JSON.parse(raw) as Partial<SudoRequestEnv>;
  if (
    typeof value.runId !== "string" ||
    typeof value.requester !== "string" ||
    !Array.isArray(value.argv) ||
    !value.argv.every((arg) => typeof arg === "string") ||
    typeof value.cwd !== "string" ||
    !value.target
  ) {
    throw new Error(`${SUDO_REQUEST_ENV} is not a valid request.`);
  }
  return {
    runId: value.runId,
    requester: value.requester,
    argv: value.argv,
    cwd: value.cwd,
    reason: typeof value.reason === "string" ? value.reason : null,
    runAs: typeof value.runAs === "string" ? value.runAs : null,
    preserveEnv: value.preserveEnv === true,
    target: value.target,
  };
}

/** The part of DaemonClient the helper uses. */
export type SudoAskClient = Pick<DaemonClient, "sudoAsk" | "close" | "getLastServerInfoMessage">;

export interface AskpassDeps {
  connect: (target: DaemonTarget) => Promise<SudoAskClient>;
  /** sudo reads the password from here. */
  stdout: { write: (text: string) => unknown };
  /** What the agent sees. */
  stderr: { write: (text: string) => unknown };
}

/**
 * The askpass helper. Exit 0 with the password and a newline on stdout, or exit 1 with nothing on
 * stdout (sudo then fails: "no password was provided").
 */
export async function runSudoAskpass(env: NodeJS.ProcessEnv, deps: AskpassDeps): Promise<number> {
  let request: SudoRequestEnv;
  try {
    request = parseSudoRequestEnv(env[SUDO_REQUEST_ENV]);
  } catch (error) {
    deps.stderr.write(`paseo sudo: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  let client: SudoAskClient;
  try {
    client = await deps.connect(request.target);
  } catch (error) {
    deps.stderr.write(
      `paseo sudo: could not reach the daemon: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
  try {
    if (client.getLastServerInfoMessage()?.features?.sudoApproval !== true) {
      deps.stderr.write(
        "paseo sudo: this daemon has sudo approval switched off or is too old for it.\n",
      );
      return 1;
    }
    deps.stderr.write("paseo sudo: waiting for approval in the app (up to 5 minutes)...\n");
    const result = await client.sudoAsk({
      requester: request.requester,
      argv: request.argv,
      cwd: request.cwd,
      reason: request.reason,
      runAs: request.runAs,
      preserveEnv: request.preserveEnv,
      runId: request.runId,
    });
    if (result.outcome === "approved" && typeof result.password === "string") {
      deps.stderr.write("paseo sudo: approved\n");
      deps.stdout.write(`${result.password}\n`);
      return 0;
    }
    deps.stderr.write(`paseo sudo: ${describeRefusal(result.outcome, result.message)}\n`);
    return 1;
  } catch (error) {
    deps.stderr.write(
      `paseo sudo: no answer: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  } finally {
    await client.close().catch(() => undefined);
  }
}

const REFUSAL_LABELS: Record<string, string> = {
  denied: "denied",
  expired: "no answer (timed out)",
  busy: "busy",
  refused: "refused",
};

function describeRefusal(outcome: string, message: string | null): string {
  const label = REFUSAL_LABELS[outcome] ?? "unavailable";
  return message ? `${label}: ${message}` : label;
}
