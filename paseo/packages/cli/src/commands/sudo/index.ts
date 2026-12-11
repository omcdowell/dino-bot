import { Command } from "commander";
import { connectToDaemon } from "../../utils/client.js";
import { selectDaemonTarget } from "../../utils/daemon-target.js";
import { runSudoAskpass, runSudoCommand } from "./sudo.js";

export function createSudoCommand(): Command {
  return new Command("sudo")
    .description(
      "Run a command with sudo; the password comes from the paired app (Approve or Deny there)",
    )
    .usage("[options] -- <command...>")
    .argument("<command...>", "The command and its arguments")
    .option("--reason <text>", "Why the command needs root (shown in the app)")
    .option("--from <name>", "Who is asking (a bot or worker:<name>); shown in the app")
    .option("-u, --user <user>", "Run as this user instead of root (sudo -u)")
    .option("-E, --preserve-env", "Keep the environment (sudo -E)")
    .action(async (command: string[], options: Record<string, unknown>, cmd: Command) => {
      const globals = cmd.optsWithGlobals() as { home?: string; host?: string };
      try {
        process.exitCode = await runSudoCommand({
          command,
          reason: typeof options.reason === "string" ? options.reason : undefined,
          from: typeof options.from === "string" ? options.from : undefined,
          user: typeof options.user === "string" ? options.user : undefined,
          preserveEnv: options.preserveEnv === true,
          target: selectDaemonTarget(globals, process.env, true),
          cwd: process.cwd(),
          env: process.env,
        });
      } catch (error) {
        process.stderr.write(
          `paseo sudo: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        process.exitCode = 1;
      }
    });
}

/** Run by bin/paseo-sudo-askpass, never by hand. */
export function createSudoAskpassCommand(): Command {
  return new Command("sudo-askpass")
    .description("sudo's askpass helper for `paseo sudo` (internal)")
    .argument("[prompt...]", "sudo's prompt (ignored)")
    .action(async () => {
      process.exitCode = await runSudoAskpass(process.env, {
        connect: (target) => connectToDaemon({ target, localCredentialOnly: true }),
        stdout: process.stdout,
        stderr: process.stderr,
      });
    });
}
