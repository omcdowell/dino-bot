import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect, type Server, type Socket } from "node:net";
import { resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  checkSudoAsker,
  createSudoAskerChecker,
  defaultSudoAskerTrust,
  expectedSudoArgs,
  linuxProcReader,
  type ProcReader,
  type SudoAskClaim,
  type SudoAskerTrust,
} from "./sudo-asker.js";

const TMP = resolve(".test-tmp-sudo-asker");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const NODE = realpathSync(process.execPath);
const UID = process.getuid?.() ?? 1000;

/** The stand-in for `bin/paseo`: connects to the port in argv and stays until stdin closes. */
const HELPER = resolve(TMP, "paseo");
writeFileSync(
  HELPER,
  `import { connect } from "node:net";
const socket = connect(Number(process.env.SUDO_ASKER_TEST_PORT), "127.0.0.1");
socket.on("error", () => process.exit(1));
process.stdin.on("end", () => process.exit(0));
process.stdin.resume();
`,
);
const HELPER_ENTRY = realpathSync(HELPER);

/** A fake sudo (not root): runs the helper the way the askpass script does, prints its pid. */
const FAKE_SUDO = resolve(TMP, "fake-sudo.mjs");
writeFileSync(
  FAKE_SUDO,
  `import { spawn } from "node:child_process";
const helper = spawn(process.execPath, ["--disable-warning=DEP0040", ${JSON.stringify(HELPER)}, "sudo-askpass", "[sudo] password:"], { stdio: ["pipe", "ignore", "inherit"] });
console.log(helper.pid);
process.stdin.on("end", () => { helper.stdin.end(); process.exit(0); });
process.stdin.resume();
`,
);

const CLAIM: SudoAskClaim = {
  argv: ["systemctl", "restart", "nginx"],
  runAs: null,
  preserveEnv: false,
};

describe("expectedSudoArgs", () => {
  it("is what paseo sudo passes sudo", () => {
    expect(expectedSudoArgs({ argv: ["ls", "--", "-x"], runAs: "www", preserveEnv: true })).toEqual(
      ["-k", "-A", "-u", "www", "-E", "--", "ls", "--", "-x"],
    );
  });
});

// ---- The rules, on a made-up process table.

interface FakeProcess {
  ppid: number;
  uids: { real: number; effective: number };
  cmdline: string[];
  exe: string | null;
  environ?: Record<string, string>;
}

const SUDO_EXE = "/usr/bin/sudo";

function table(overrides: { helper?: Partial<FakeProcess>; sudo?: Partial<FakeProcess> } = {}) {
  const processes = new Map<number, FakeProcess>([
    [
      200,
      {
        ppid: 100,
        uids: { real: UID, effective: UID },
        cmdline: [NODE, "--disable-warning=DEP0040", HELPER, "sudo-askpass", "[sudo] password:"],
        exe: NODE,
        ...overrides.helper,
      },
    ],
    [
      100,
      {
        ppid: 1,
        uids: { real: UID, effective: 0 },
        cmdline: ["sudo", ...expectedSudoArgs(CLAIM)],
        exe: null,
        ...overrides.sudo,
      },
    ],
  ]);
  return processes;
}

function procOf(processes: Map<number, FakeProcess>, owners: number[] = [200]): ProcReader {
  const get = (pid: number) => {
    const entry = processes.get(pid);
    if (!entry) throw new Error(`no process ${pid}`);
    return entry;
  };
  return {
    socketOwners: async () => owners,
    ppid: async (pid) => get(pid).ppid,
    uids: async (pid) => get(pid).uids,
    cmdline: async (pid) => get(pid).cmdline,
    exe: async (pid) => get(pid).exe,
    environ: async (pid) => get(pid).environ ?? {},
  };
}

const TRUST: SudoAskerTrust = {
  uid: UID,
  sudoEffectiveUid: 0,
  nodeExe: NODE,
  cliEntry: HELPER_ENTRY,
  sudoExes: [SUDO_EXE],
  sudoLauncher: (cmdline) => (cmdline[0] === "sudo" ? 1 : null),
};

const CONNECTION = { localPort: 6767, remotePort: 40000 };

function check(proc: ProcReader, claim: SudoAskClaim = CLAIM, trust = TRUST) {
  return checkSudoAsker({ connection: CONNECTION, claim, trust, proc });
}

describe("checkSudoAsker", () => {
  it("accepts paseo's helper whose parent is sudo running the claimed command", async () => {
    await expect(check(procOf(table()))).resolves.toEqual({ ok: true, pid: 200, sudoPid: 100 });
    // A readable exe (a root daemon) must be the system's sudo.
    await expect(check(procOf(table({ sudo: { exe: SUDO_EXE } })))).resolves.toMatchObject({
      ok: true,
    });
  });

  it.each([
    ["no process holds the connection", procOf(table(), []), /no process/],
    ["two processes hold it", procOf(table(), [200, 300]), /more than one process/],
    [
      "another program asks",
      procOf(table({ helper: { exe: "/usr/bin/python3" } })),
      /daemon's Node/,
    ],
    [
      "Node runs some other script",
      procOf(table({ helper: { cmdline: [NODE, "/srv/evil.mjs", "sudo-askpass"] } })),
      /askpass helper/,
    ],
    [
      "Node runs a copy of the CLI elsewhere",
      procOf(
        table({
          helper: { cmdline: [NODE, "--disable-warning=DEP0040", FAKE_SUDO, "sudo-askpass"] },
        }),
      ),
      /different paseo CLI/,
    ],
    [
      "Node is told to load other code",
      procOf(table({ helper: { environ: { NODE_OPTIONS: "--require ./hook.cjs" } } })),
      /NODE_OPTIONS/,
    ],
    [
      "the parent is not running as root",
      procOf(table({ sudo: { uids: { real: UID, effective: UID } } })),
      /not sudo run by this user/,
    ],
    [
      "the parent is root but for another user",
      procOf(table({ sudo: { uids: { real: UID + 1, effective: 0 } } })),
      /not sudo run by this user/,
    ],
    [
      "the parent's readable exe is not sudo",
      procOf(table({ sudo: { exe: "/usr/bin/su" } })),
      /system's sudo/,
    ],
    [
      "the parent is some other root program",
      procOf(table({ sudo: { cmdline: ["pkexec", ...expectedSudoArgs(CLAIM)] } })),
      /parent is not sudo/,
    ],
    [
      "sudo runs another command than the card shows",
      procOf(table({ sudo: { cmdline: ["sudo", "-k", "-A", "--", "rm", "-rf", "/srv"] } })),
      /different command/,
    ],
    [
      "sudo runs it as another user than the card shows",
      procOf(table({ sudo: { cmdline: ["sudo", "-k", "-A", "-u", "root", "--", ...CLAIM.argv] } })),
      /different command/,
    ],
  ])("refuses when %s", async (_name, proc, reason) => {
    const result = await check(proc);
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.reason).toMatch(reason);
  });

  it("refuses without a TCP connection, a CLI to compare with, or a readable /proc", async () => {
    await expect(
      checkSudoAsker({ connection: null, claim: CLAIM, trust: TRUST, proc: procOf(table()) }),
    ).resolves.toMatchObject({ ok: false, reason: /not over TCP/ });
    await expect(
      check(procOf(table()), CLAIM, { ...TRUST, cliEntry: null }),
    ).resolves.toMatchObject({ ok: false });
    const broken = { ...procOf(table()), ppid: async () => Promise.reject(new Error("ENOENT")) };
    await expect(check(broken)).resolves.toMatchObject({
      ok: false,
      reason: /could not be checked/,
    });
  });
});

// ---- The same checks on real processes and the real /proc.

const started: ChildProcess[] = [];
let server: Server | null = null;
afterEach(() => {
  for (const child of started.splice(0)) child.kill();
  server?.close();
  server = null;
});

async function listen(): Promise<{ port: number; nextConnection: () => Promise<Socket> }> {
  const waiting: Array<(socket: Socket) => void> = [];
  server = createServer((socket) => waiting.shift()?.(socket));
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return {
    port: address.port,
    nextConnection: () => new Promise((done) => waiting.push(done)),
  };
}

function connectionOf(socket: Socket) {
  return { localPort: socket.localPort!, remotePort: socket.remotePort! };
}

function startFakeSudo(
  port: number,
  args: string[],
): Promise<{ sudoPid: number; helperPid: number }> {
  const child = spawn(process.execPath, [FAKE_SUDO, ...args], {
    env: { ...process.env, SUDO_ASKER_TEST_PORT: String(port), NODE_OPTIONS: "" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  started.push(child);
  return new Promise((done, fail) => {
    child.stdout!.once("data", (chunk: Buffer) =>
      done({ sudoPid: child.pid!, helperPid: Number(String(chunk).trim()) }),
    );
    child.once("exit", (code) => fail(new Error(`fake sudo exited ${code}`)));
  });
}

/** Trust for the fake sudo: it is this user's Node, not root, launched as `node fake-sudo.mjs`. */
const FAKE_TRUST: SudoAskerTrust = {
  ...TRUST,
  sudoEffectiveUid: UID,
  sudoExes: [NODE],
  sudoLauncher: (cmdline) =>
    cmdline[0] === process.execPath && cmdline[1] === FAKE_SUDO ? 2 : null,
};

describe.runIf(process.platform === "linux")("checkSudoAsker on this machine's /proc", () => {
  it("finds the helper behind a real connection and its sudo, and checks sudo's command", async () => {
    const { port, nextConnection } = await listen();
    const accepted = nextConnection();
    const { sudoPid, helperPid } = await startFakeSudo(port, expectedSudoArgs(CLAIM));
    const connection = connectionOf(await accepted);

    const fakeAware = createSudoAskerChecker(FAKE_TRUST, linuxProcReader);
    await expect(fakeAware(connection, CLAIM)).resolves.toEqual({
      ok: true,
      pid: helperPid,
      sudoPid,
    });
    // The card would show another command than the one this sudo runs.
    await expect(fakeAware(connection, { ...CLAIM, argv: ["id"] })).resolves.toMatchObject({
      ok: false,
      reason: expect.stringMatching(/different command/),
    });
    // The daemon's real rules (with this stand-in as the CLI): a sudo that is not root is no sudo.
    const real = createSudoAskerChecker({ ...defaultSudoAskerTrust(), cliEntry: HELPER_ENTRY });
    await expect(real(connection, CLAIM)).resolves.toMatchObject({
      ok: false,
      reason: expect.stringMatching(/not sudo run by this user/),
    });
  });

  it("refuses the helper run without sudo, and any other process asking", async () => {
    const { port, nextConnection } = await listen();
    const checkFake = createSudoAskerChecker(FAKE_TRUST, linuxProcReader);

    // The real helper, started straight from here: its parent is this test, not sudo.
    let accepted = nextConnection();
    const direct = spawn(process.execPath, ["--disable-warning=DEP0040", HELPER, "sudo-askpass"], {
      env: { ...process.env, SUDO_ASKER_TEST_PORT: String(port), NODE_OPTIONS: "" },
      stdio: ["pipe", "ignore", "inherit"],
    });
    started.push(direct);
    await expect(checkFake(connectionOf(await accepted), CLAIM)).resolves.toMatchObject({
      ok: false,
      reason: expect.stringMatching(/parent is not sudo/),
    });

    // This test process connecting itself, as a fake asker would.
    accepted = nextConnection();
    const self = connect(port, "127.0.0.1");
    try {
      await expect(checkFake(connectionOf(await accepted), CLAIM)).resolves.toMatchObject({
        ok: false,
        reason: expect.stringMatching(/askpass helper/),
      });
    } finally {
      self.destroy();
    }
  });

  it("knows this install's Node and paseo CLI", () => {
    const trust = defaultSudoAskerTrust();
    expect(trust.nodeExe).toBe(NODE);
    expect(trust.cliEntry).toMatch(/[/\\]cli[/\\]bin[/\\]paseo$/);
    expect(trust.sudoEffectiveUid).toBe(0);
  });
});
