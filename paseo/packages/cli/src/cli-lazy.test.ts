import { beforeAll, describe, expect, it } from "vitest";
import { createCli, resolveTopLevelCommand, TOP_LEVEL_COMMAND_NAMES } from "./cli.js";

// The first full build imports every command module (vitest transforms them on first import).
beforeAll(async () => {
  await createCli();
}, 120_000);

describe("lazy top-level commands", () => {
  it("knows every top-level command name without building the CLI", async () => {
    const names = (await createCli()).commands.map((command) => command.name());
    expect([...TOP_LEVEL_COMMAND_NAMES]).toEqual(names);
  });

  it("builds one command exactly as the full CLI does", async () => {
    const full = await createCli();
    for (const name of TOP_LEVEL_COMMAND_NAMES) {
      const only = await createCli({ only: name });
      expect(only.commands.map((command) => command.name())).toEqual([name]);
      const expected = full.commands.find((command) => command.name() === name)!;
      expect(only.commands[0]!.helpInformation()).toBe(expected.helpInformation());
    }
  });

  it("rejects an unknown command name", async () => {
    await expect(createCli({ only: "nosuch" })).rejects.toThrow("nosuch");
  });

  it("finds the command after root options and their values", () => {
    expect(resolveTopLevelCommand(["ls", "-a"])).toBe("ls");
    expect(resolveTopLevelCommand(["--json", "ls"])).toBe("ls");
    expect(resolveTopLevelCommand(["-o", "json", "ls"])).toBe("ls");
    expect(resolveTopLevelCommand(["--format", "ls", "run"])).toBe("run");
    expect(resolveTopLevelCommand(["--host", "example:1", "agent", "ls"])).toBe("agent");
    expect(resolveTopLevelCommand(["--format=json", "ls"])).toBe("ls");
  });

  it("leaves help, unknown commands and bare options to the full CLI", () => {
    expect(resolveTopLevelCommand([])).toBeUndefined();
    expect(resolveTopLevelCommand(["--help"])).toBeUndefined();
    expect(resolveTopLevelCommand(["help", "ls"])).toBeUndefined();
    expect(resolveTopLevelCommand(["lss"])).toBeUndefined();
    expect(resolveTopLevelCommand(["--", "ls"])).toBeUndefined();
  });
});
