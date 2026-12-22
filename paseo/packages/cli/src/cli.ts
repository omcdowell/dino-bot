import { Command, Option } from "commander";
import { withOutput } from "./output/index.js";
import {
  addDaemonHostOption,
  addJsonAndDaemonHostOptions,
  withGlobalOptions,
} from "./utils/command-options.js";
import { resolveCliVersion } from "./version.js";

const VERSION = resolveCliVersion();

interface TopLevelCommand {
  name: string;
  hidden?: boolean;
  /** Imports the command's modules and adds the command to the program. */
  register: (program: Command) => Promise<void>;
}

const add = (program: Command, command: Command, hidden = false) =>
  program.addCommand(command, hidden ? { hidden } : undefined);

// Every top-level command, in help order. A command's modules are imported only when it is
// registered, so `paseo ls` loads the ls command and nothing else.
const TOP_LEVEL_COMMANDS: readonly TopLevelCommand[] = [
  // Primary agent commands (top-level)
  {
    name: "ls",
    register: async (program) => {
      const { addLsOptions, runLsCommand } = await import("./commands/agent/ls.js");
      addJsonAndDaemonHostOptions(addLsOptions(program.command("ls"))).action(
        withOutput(runLsCommand),
      );
    },
  },
  {
    name: "run",
    register: async (program) => {
      const { addRunOptions, runRunCommand } = await import("./commands/agent/run.js");
      addJsonAndDaemonHostOptions(addRunOptions(program.command("run"))).action(
        withOutput(runRunCommand),
      );
    },
  },
  {
    name: "import",
    register: async (program) => {
      const { addImportOptions, runImportCommand } = await import("./commands/agent/import.js");
      addJsonAndDaemonHostOptions(addImportOptions(program.command("import"))).action(
        withOutput(runImportCommand),
      );
    },
  },
  {
    name: "clone",
    register: async (program) => {
      const { runCloneCommand } = await import("./commands/clone.js");
      addJsonAndDaemonHostOptions(
        program
          .command("clone")
          .description("Clone a GitHub repo and register it as a Paseo workspace")
          .argument("<repo>", "GitHub repo in owner/repo format or a full git remote URL")
          .requiredOption(
            "--dir <path>",
            "Parent directory to clone into (for example: ~/workspace)",
          ),
      )
        .addOption(
          new Option(
            "--protocol <protocol>",
            "Protocol for owner/repo shorthand repositories",
          ).choices(["https", "ssh"]),
        )
        .action(withOutput(runCloneCommand));
    },
  },
  {
    name: "attach",
    register: async (program) => {
      const { addAttachOptions, runAttachCommand } = await import("./commands/agent/attach.js");
      addDaemonHostOption(addAttachOptions(program.command("attach"))).action(
        withGlobalOptions(runAttachCommand),
      );
    },
  },
  {
    name: "logs",
    register: async (program) => {
      const { addLogsOptions, runLogsCommand } = await import("./commands/agent/logs.js");
      addDaemonHostOption(addLogsOptions(program.command("logs"))).action(
        withGlobalOptions(runLogsCommand),
      );
    },
  },
  {
    name: "stop",
    register: async (program) => {
      const { addStopOptions, runStopCommand } = await import("./commands/agent/stop.js");
      addJsonAndDaemonHostOptions(addStopOptions(program.command("stop"))).action(
        withOutput(runStopCommand),
      );
    },
  },
  {
    name: "delete",
    register: async (program) => {
      const { addDeleteOptions, runDeleteCommand } = await import("./commands/agent/delete.js");
      addJsonAndDaemonHostOptions(addDeleteOptions(program.command("delete"))).action(
        withOutput(runDeleteCommand),
      );
    },
  },
  {
    name: "send",
    register: async (program) => {
      const { addSendOptions, runSendCommand } = await import("./commands/agent/send.js");
      addJsonAndDaemonHostOptions(addSendOptions(program.command("send"))).action(
        withOutput(runSendCommand),
      );
    },
  },
  {
    name: "inspect",
    register: async (program) => {
      const { addInspectOptions, runInspectCommand } = await import("./commands/agent/inspect.js");
      addJsonAndDaemonHostOptions(addInspectOptions(program.command("inspect"))).action(
        withOutput(runInspectCommand),
      );
    },
  },
  {
    name: "wait",
    register: async (program) => {
      const { addWaitOptions, runWaitCommand } = await import("./commands/agent/wait.js");
      addJsonAndDaemonHostOptions(addWaitOptions(program.command("wait"))).action(
        withOutput(runWaitCommand),
      );
    },
  },
  {
    name: "archive",
    register: async (program) => {
      const { addArchiveOptions, runArchiveCommand } = await import("./commands/agent/archive.js");
      addJsonAndDaemonHostOptions(addArchiveOptions(program.command("archive"))).action(
        withOutput(runArchiveCommand),
      );
    },
  },
  // Top-level local daemon shortcuts
  {
    name: "onboard",
    register: async (program) => {
      add(program, (await import("./commands/onboard.js")).onboardCommand());
    },
  },
  {
    name: "start",
    register: async (program) => {
      add(program, (await import("./commands/daemon/start.js")).startCommand());
    },
  },
  {
    name: "hooks",
    register: async (program) => {
      add(program, (await import("./commands/hooks.js")).createHooksCommand());
    },
  },
  {
    name: "status",
    register: async (program) => {
      add(program, (await import("./commands/daemon/status.js")).daemonStatusCommand());
    },
  },
  {
    name: "restart",
    register: async (program) => {
      add(program, (await import("./commands/daemon/restart.js")).daemonRestartCommand());
    },
  },
  {
    name: "reload",
    register: async (program) => {
      add(program, (await import("./commands/daemon/reload.js")).daemonReloadCommand());
    },
  },
  {
    name: "pair",
    register: async (program) => {
      add(program, (await import("./commands/daemon/pair.js")).pairCommand());
    },
  },
  // Advanced agent commands (less common operations)
  {
    name: "agent",
    register: async (program) => {
      add(program, (await import("./commands/agent/index.js")).createAgentCommand());
    },
  },
  // Daemon commands
  {
    name: "daemon",
    register: async (program) => {
      add(program, (await import("./commands/daemon/index.js")).createDaemonCommand());
    },
  },
  {
    name: "hub",
    register: async (program) => {
      add(program, (await import("./commands/hub/index.js")).createHubCommand());
    },
  },
  // Terminal commands
  {
    name: "terminal",
    register: async (program) => {
      add(program, (await import("./commands/terminal/index.js")).createTerminalCommand());
    },
  },
  // Workspace script commands
  {
    name: "script",
    register: async (program) => {
      add(program, (await import("./commands/script/index.js")).createScriptCommand());
    },
  },
  // Schedule commands
  {
    name: "schedule",
    register: async (program) => {
      add(program, (await import("./commands/schedule/index.js")).createScheduleCommand());
    },
  },
  {
    name: "heartbeat",
    register: async (program) => {
      add(program, (await import("./commands/heartbeat/index.js")).createHeartbeatCommand());
    },
  },
  // Permission commands
  {
    name: "permit",
    register: async (program) => {
      add(program, (await import("./commands/permit/index.js")).createPermitCommand());
    },
  },
  // Sudo with the password from the paired app (sudo-askpass: the helper sudo runs)
  {
    name: "sudo",
    register: async (program) => {
      add(program, (await import("./commands/sudo/index.js")).createSudoCommand());
    },
  },
  {
    name: "sudo-askpass",
    hidden: true,
    register: async (program) => {
      add(program, (await import("./commands/sudo/index.js")).createSudoAskpassCommand(), true);
    },
  },
  // Provider commands
  {
    name: "provider",
    register: async (program) => {
      add(program, (await import("./commands/provider/index.js")).createProviderCommand());
    },
  },
  {
    name: "plugin",
    register: async (program) => {
      add(program, (await import("./commands/plugin/index.js")).createPluginCommand());
    },
  },
  // Speech model commands
  {
    name: "speech",
    register: async (program) => {
      add(program, (await import("./commands/speech/index.js")).createSpeechCommand());
    },
  },
  // Workspace commands
  {
    name: "project",
    register: async (program) => {
      add(program, (await import("./commands/project/index.js")).createProjectCommand());
    },
  },
  {
    name: "workspace",
    register: async (program) => {
      add(program, (await import("./commands/workspace/index.js")).createWorkspaceCommand());
    },
  },
  // COMPAT(worktreeCli): legacy command alias added before workspace was the product unit.
  // Added in v0.2.0; remove after 2027-01-17.
  {
    name: "worktree",
    hidden: true,
    register: async (program) => {
      add(program, (await import("./commands/worktree/index.js")).createWorktreeCommand(), true);
    },
  },
];

/** Names of every top-level command, known without importing any command module. */
export const TOP_LEVEL_COMMAND_NAMES: ReadonlySet<string> = new Set(
  TOP_LEVEL_COMMANDS.map((command) => command.name),
);

function createRootProgram(): Command {
  const program = new Command();

  program
    .name("paseo")
    .description("Paseo CLI - control your AI coding agents from the command line")
    .version(VERSION, "-v, --version", "output the version number")
    // Global output options
    .option("-o, --format <format>", "output format: table, json, yaml", "table")
    .option("--json", "output in JSON format (alias for --format json)")
    .option("-q, --quiet", "minimal output (IDs only)")
    .option("--no-headers", "omit table headers")
    .option("--no-color", "disable colored output");
  addDaemonHostOption(program);
  return program;
}

/**
 * The top-level command an argv runs, when it can be told without building the CLI; undefined
 * when the argv needs the whole CLI (no command, `help`, an unknown command, `--`).
 */
export function resolveTopLevelCommand(argv: readonly string[]): string | undefined {
  const valueOptions = new Set<string>();
  for (const option of createRootProgram().options) {
    if (!option.required && !option.optional) continue;
    if (option.short) valueOptions.add(option.short);
    if (option.long) valueOptions.add(option.long);
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--") return undefined;
    if (!arg.startsWith("-") || arg === "-") {
      return TOP_LEVEL_COMMAND_NAMES.has(arg) ? arg : undefined;
    }
    if (valueOptions.has(arg)) index += 1;
  }
  return undefined;
}

/**
 * Builds the CLI. With `only`, the program holds just that top-level command (its modules are
 * the only command modules imported); without it, every command.
 */
export async function createCli(options: { only?: string } = {}): Promise<Command> {
  const program = createRootProgram();
  const commands =
    options.only === undefined
      ? TOP_LEVEL_COMMANDS
      : TOP_LEVEL_COMMANDS.filter((command) => command.name === options.only);
  if (options.only !== undefined && commands.length === 0) {
    throw new Error(`Unknown top-level command: ${options.only}`);
  }
  for (const command of commands) await command.register(program);

  // Stop root parsing at the command so `plugin update --version` belongs to update.
  // Keep global options available after a command, as they were before positional parsing.
  program.enablePositionalOptions();
  for (const command of program.commands) {
    for (const option of program.options) {
      if (option.long === "--version") continue;
      if (!command.options.some((local) => local.long === option.long)) command.addOption(option);
      if (option.long === "--home" || option.long === "--host") continue;
      command.on(`option:${option.name()}`, () => {
        const key = option.attributeName();
        program.setOptionValueWithSource(key, command.opts()[key], "cli");
      });
    }
    if (command.name() !== "plugin")
      command.version(VERSION, "-v, --version", "output the version number");
  }
  // `paseo sudo -- ls -la`: everything after the command is the command's (needs the parent's
  // positional options, so it is set here rather than in createSudoCommand).
  program.commands.find((command) => command.name() === "sudo")?.passThroughOptions();

  const enforceSelectorDuplicates = (command: Command) => {
    for (const option of command.options) {
      if (option.long !== "--home" && option.long !== "--host") continue;
      option.argParser((value: string, previous: string | undefined) => {
        if (previous !== undefined && previous !== value)
          throw {
            code: "TARGET_AMBIGUOUS",
            message: `Conflicting duplicate ${option.long} selectors.`,
          };
        return value;
      });
    }
    command.commands.forEach(enforceSelectorDuplicates);
  };
  enforceSelectorDuplicates(program);
  return program;
}
