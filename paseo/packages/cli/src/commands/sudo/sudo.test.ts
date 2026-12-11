import { existsSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  askpassScriptPath,
  buildSudoInvocation,
  parseSudoRequestEnv,
  resolveRequester,
  runSudoAskpass,
  runSudoCommand,
  SUDO_REQUEST_ENV,
  type SudoAskClient,
} from "./sudo.js";

const MARKER = "marker-pw-cli-9e21";
const PATHS = {
  askpass: "/opt/x/bin/paseo-sudo-askpass",
  node: "/opt/x/node",
  cli: "/opt/x/paseo",
};
const TARGET = { kind: "instance", home: "/srv/home" } as const;

function input(overrides: Partial<Parameters<typeof buildSudoInvocation>[0]> = {}) {
  return {
    command: ["systemctl", "restart", "nginx"],
    target: TARGET,
    cwd: "/srv/work",
    env: { PATH: "/usr/bin", NODE_OPTIONS: "--require ./hook.cjs" },
    ...overrides,
  };
}

describe("buildSudoInvocation", () => {
  it("runs sudo -k -A with the helper and the request in the environment", () => {
    const { args, env } = buildSudoInvocation(input({ reason: "  reload  " }), PATHS, "run-1");
    expect(args).toEqual(["-k", "-A", "--", "systemctl", "restart", "nginx"]);
    expect(env.SUDO_ASKPASS).toBe(PATHS.askpass);
    expect(env.PASEO_SUDO_NODE).toBe(PATHS.node);
    expect(env.PASEO_SUDO_CLI).toBe(PATHS.cli);
    expect(env.PATH).toBe("/usr/bin");
    expect(env).not.toHaveProperty("NODE_OPTIONS");
    expect(parseSudoRequestEnv(env[SUDO_REQUEST_ENV])).toEqual({
      runId: "run-1",
      requester: expect.any(String),
      argv: ["systemctl", "restart", "nginx"],
      cwd: "/srv/work",
      reason: "reload",
      runAs: null,
      preserveEnv: false,
      target: TARGET,
    });
  });

  it("passes -u and -E before the command, and keeps the command's own flags", () => {
    const { args } = buildSudoInvocation(
      input({ command: ["ls", "-la", "--", "-x"], user: "www", preserveEnv: true }),
      PATHS,
    );
    expect(args).toEqual(["-k", "-A", "-u", "www", "-E", "--", "ls", "-la", "--", "-x"]);
  });

  it("refuses an empty command", () => {
    expect(() => buildSudoInvocation(input({ command: [] }), PATHS)).toThrow(/Usage/);
  });
});

describe("resolveRequester", () => {
  it("uses --from, then the Paseo agent, then the Unix user", () => {
    expect(resolveRequester(" worker:alpha ", { PASEO_AGENT_ID: "abc" })).toBe("worker:alpha");
    expect(resolveRequester(undefined, { PASEO_AGENT_ID: "0123456789abcdef" })).toBe(
      "agent:0123456789ab",
    );
    expect(resolveRequester(undefined, {}).length).toBeGreaterThan(0);
  });
});

describe("runSudoCommand", () => {
  it("returns sudo's exit code and runs sudo -k afterwards, even when sudo fails", async () => {
    const calls: string[] = [];
    const code = await runSudoCommand(input(), {
      run: async (args) => {
        calls.push(`run ${args.join(" ")}`);
        return 1;
      },
      forget: () => calls.push("forget"),
    });
    expect(code).toBe(1);
    expect(calls).toEqual(["run -k -A -- systemctl restart nginx", "forget"]);
  });
});

describe("the askpass helper", () => {
  it("ships executable next to the CLI", () => {
    const path = askpassScriptPath();
    expect(existsSync(path)).toBe(true);
    expect(statSync(path).mode & 0o111).not.toBe(0);
  });

  function requestEnv() {
    return buildSudoInvocation(input({ from: "worker:alpha" }), PATHS, "run-7").env;
  }

  function fakeClient(result: Awaited<ReturnType<SudoAskClient["sudoAsk"]>>, sudoApproval = true) {
    const asked: unknown[] = [];
    const client = {
      getLastServerInfoMessage: () => ({ features: { sudoApproval } }),
      sudoAsk: async (options: unknown) => {
        asked.push(options);
        return result;
      },
      close: async () => undefined,
    } as unknown as SudoAskClient;
    return { client, asked };
  }

  function sink() {
    let text = "";
    return { write: (chunk: string) => (text += chunk), text: () => text };
  }

  it("prints the approved password on stdout only, and only 'approved' on stderr", async () => {
    const { client, asked } = fakeClient({
      requestId: "r",
      outcome: "approved",
      password: MARKER,
      message: null,
    });
    const stdout = sink();
    const stderr = sink();
    const code = await runSudoAskpass(requestEnv(), {
      connect: async () => client,
      stdout,
      stderr,
    });
    expect(code).toBe(0);
    expect(stdout.text()).toBe(`${MARKER}\n`);
    expect(stderr.text()).not.toContain(MARKER);
    expect(stderr.text()).toContain("approved");
    expect(asked).toEqual([
      {
        requester: "worker:alpha",
        argv: ["systemctl", "restart", "nginx"],
        cwd: "/srv/work",
        reason: null,
        runAs: null,
        preserveEnv: false,
        runId: "run-7",
      },
    ]);
  });

  it.each([
    ["denied", "Denied in the app.", /denied: Denied in the app/],
    ["expired", "No answer within 5 minutes.", /timed out/],
    ["busy", "worker:alpha already has a sudo request waiting.", /busy/],
  ] as const)("exits 1 with nothing on stdout when %s", async (outcome, message, shown) => {
    const { client } = fakeClient({ requestId: "r", outcome, message });
    const stdout = sink();
    const stderr = sink();
    expect(
      await runSudoAskpass(requestEnv(), { connect: async () => client, stdout, stderr }),
    ).toBe(1);
    expect(stdout.text()).toBe("");
    expect(stderr.text()).toMatch(shown);
  });

  it("fails without asking when the daemon has no sudo approval", async () => {
    const { client, asked } = fakeClient(
      { requestId: "r", outcome: "approved", password: MARKER, message: null },
      false,
    );
    const stdout = sink();
    const stderr = sink();
    expect(
      await runSudoAskpass(requestEnv(), { connect: async () => client, stdout, stderr }),
    ).toBe(1);
    expect(asked).toEqual([]);
    expect(stdout.text()).toBe("");
  });

  it("fails when the daemon cannot be reached, or when not run under paseo sudo", async () => {
    const stdout = sink();
    const stderr = sink();
    const unreachable = async () => {
      throw new Error("connect ECONNREFUSED");
    };
    expect(await runSudoAskpass(requestEnv(), { connect: unreachable, stdout, stderr })).toBe(1);
    expect(await runSudoAskpass({}, { connect: unreachable, stdout, stderr })).toBe(1);
    expect(stdout.text()).toBe("");
    expect(stderr.text()).toMatch(/could not reach the daemon[\s\S]*only under `paseo sudo`/);
  });
});
