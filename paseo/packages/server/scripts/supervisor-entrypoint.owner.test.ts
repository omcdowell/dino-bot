import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import { isPidAlive } from "../src/server/owner-watch.js";

async function freePort(): Promise<number> {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function accepts(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.end();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });
}

// DT5 (21 Dec): an e2e or lab daemon outlived the process that started it for weeks whenever
// that process died without running its teardown (SIGKILL from a timeout, a closed pane). The
// owner here spawns the daemon the way the Playwright helper does (same process group, no
// detach) and is then SIGKILLed alone: with PASEO_OWNER_PID set, the daemon must stop by itself.
test.runIf(process.platform !== "win32")(
  "a daemon started with PASEO_OWNER_PID stops by itself once its owner is SIGKILLed",
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-owner-"));
    const port = await freePort();
    const infoPath = path.join(root, "pids.json");
    const reportPath = path.join(root, "worker-env.json");
    const preloadPath = path.join(root, "report-worker-env.mjs");
    const ownerPath = path.join(root, "owner.mjs");
    await writeFile(
      preloadPath,
      `
      import { writeFileSync } from "node:fs";
      if (/daemon-worker\\.(ts|js)$/.test(process.argv[1] ?? "")) {
        writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({ pid: process.pid, owner: process.env.PASEO_OWNER_PID ?? null }));
      }
    `,
    );
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("PASEO_")),
    );
    await writeFile(
      ownerPath,
      `
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      const child = spawn(process.execPath, ["--import", "tsx", ${JSON.stringify(
        fileURLToPath(new URL("./supervisor-entrypoint.ts", import.meta.url)),
      )}], {
        cwd: ${JSON.stringify(fileURLToPath(new URL("../../../", import.meta.url)))},
        env: { ...process.env, PASEO_OWNER_PID: String(process.pid) },
        stdio: "ignore",
      });
      writeFileSync(${JSON.stringify(infoPath)}, JSON.stringify({ supervisor: child.pid }));
      setInterval(() => {}, 1 << 30);
    `,
    );
    const owner = spawn(process.execPath, [ownerPath], {
      env: {
        ...env,
        HOME: root,
        PASEO_HOME: path.join(root, "home"),
        PASEO_LISTEN: `127.0.0.1:${port}`,
        PASEO_RELAY_ENABLED: "0",
        PASEO_DICTATION_ENABLED: "0",
        PASEO_VOICE_MODE_ENABLED: "0",
        NODE_OPTIONS: `--import=${pathToFileURL(preloadPath).href}`,
      },
      stdio: "ignore",
    });
    const started: number[] = [];
    onTestFinished(async () => {
      // Whatever the result, nothing this test started outlives it.
      for (const pid of [owner.pid, ...started]) {
        try {
          if (pid) process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      await rm(root, { recursive: true, force: true });
    });

    await expect
      .poll(() => readFile(infoPath, "utf8").catch(() => null), { timeout: 20_000 })
      .not.toBeNull();
    const { supervisor } = JSON.parse(await readFile(infoPath, "utf8")) as { supervisor: number };
    started.push(supervisor);
    await expect.poll(() => accepts(port), { timeout: 60_000, interval: 200 }).toBe(true);
    const report = JSON.parse(await readFile(reportPath, "utf8")) as {
      pid: number;
      owner: string | null;
    };
    started.push(report.pid);

    owner.kill("SIGKILL");
    await once(owner, "exit");

    await expect
      .poll(() => isPidAlive(supervisor) || isPidAlive(report.pid), {
        timeout: 20_000,
        interval: 200,
        message: `supervisor ${supervisor} or worker ${report.pid} still runs after its owner died`,
      })
      .toBe(false);
    expect(await accepts(port)).toBe(false);
    // The worker, and so every agent it starts, does not inherit the owner tie.
    expect(report.owner).toBeNull();
  },
  120_000,
);
