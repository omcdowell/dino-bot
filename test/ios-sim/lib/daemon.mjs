// A throwaway daemon for the simulator layer: its own PASEO_HOME, its own loopback port, mock
// providers, relay off, and the steer fixture plugin. Never the live install: the home is created
// fresh under the run folder and the port is the layer's own (default 6797, not 6767).
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync, openSync, fstatSync, readSync, closeSync } from "node:fs";
import { join } from "node:path";
import net from "node:net";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1", () => { s.end(); resolve(true); });
    s.setTimeout(1000, () => { s.destroy(); resolve(false); });
    s.on("error", () => resolve(false));
  });
}

/**
 * @param {{ tree: string, home: string, port: number, plugins?: Record<string,string>, env?: Record<string,string>, log?: string, serverId?: string }} o
 *   env: extra variables for the daemon (a plugin's own roots under the run folder)
 */
export async function startDaemon(o) {
  if (o.port === 6767) throw new Error("port 6767 is the live daemon's; the layer uses its own");
  if (await portOpen(o.port)) throw new Error(`port ${o.port} is already in use`);
  mkdirSync(o.home, { recursive: true });
  const plugins = Object.fromEntries(
    Object.entries(o.plugins ?? {}).map(([id, path]) => [id, { source: "directory", path, enabled: true }]),
  );
  if (Object.keys(plugins).length) {
    writeFileSync(join(o.home, "config.json"), `${JSON.stringify({ pluginsEnabled: true, plugins }, null, 2)}\n`);
  }
  const serverDir = join(o.tree, "packages", "server");
  // Nothing of the live install leaks in: drop every inherited PASEO_/DINOBOT_ variable (home,
  // password, listen address) and set only the layer's own.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(PASEO|DINOBOT)_/.test(k)));
  const env = {
    ...inherited,
    PASEO_HOME: o.home,
    PASEO_LISTEN: `127.0.0.1:${o.port}`,
    PASEO_RELAY_ENABLED: "0",
    PASEO_MOCK_PROVIDERS: "1",
    PASEO_DICTATION_ENABLED: "0",
    PASEO_VOICE_MODE_ENABLED: "0",
    PASEO_SERVER_ID: o.serverId ?? "srv_iossim",
    ...(o.env ?? {}),
    // Stops by itself when this run dies, however it dies (paseo/.../owner-watch.ts).
    PASEO_OWNER_PID: String(process.pid),
  };
  const out = o.log ? openSync(o.log, "a") : "ignore";
  const child = spawn(process.execPath, ["dist/scripts/supervisor-entrypoint.js"], {
    cwd: serverDir,
    env,
    stdio: ["ignore", out, out],
  });
  const deadline = Date.now() + 90_000;
  while (!(await portOpen(o.port))) {
    if (child.exitCode !== null) throw new Error(`daemon exited before listening (code ${child.exitCode}); see ${o.log ?? "its output"}`);
    if (Date.now() > deadline) { child.kill("SIGTERM"); throw new Error("daemon did not listen within 90 s"); }
    await sleep(200);
  }
  const idFile = join(o.home, "server-id");
  const serverId = existsSync(idFile) ? readFileSync(idFile, "utf8").trim() : env.PASEO_SERVER_ID;
  return {
    port: o.port,
    home: o.home,
    serverId,
    url: `ws://127.0.0.1:${o.port}/ws`,
    pid: child.pid,
    async stop() {
      if (child.exitCode !== null) return;
      const gone = new Promise((r) => child.once("exit", r));
      child.kill("SIGTERM");
      const t = setTimeout(() => child.kill("SIGKILL"), 10_000);
      await gone;
      clearTimeout(t);
    },
  };
}

/** The ids of the clients the daemon logged a hello from in `text` (its log, from some byte on),
 * leaving out the daemon's own plugins and the layer's observer: the app's sessions. */
export function appHellos(text) {
  const ids = [];
  for (const line of text.split("\n")) {
    if (!line.includes('"Client connected via hello"')) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    const id = String(j.clientId ?? "");
    if (id && !id.startsWith("plugin:") && !id.startsWith("ios-sim-observer-")) ids.push(id);
  }
  return ids;
}

/** Resolves with the app's client id once the daemon's log, from byte `from` on, has the app's
 * hello: a restarted daemon is ready for the app only then (14 Dec: group-chat opened 3.5 s before
 * the app was back and showed "Transport not connected"). */
export async function waitForAppSession(log, from, { timeoutMs = 60_000 } = {}) {
  const t0 = Date.now();
  for (;;) {
    let text = "";
    try {
      const fd = openSync(log, "r");
      try {
        const size = fstatSync(fd).size;
        if (size > from) {
          const buf = Buffer.alloc(size - from);
          readSync(fd, buf, 0, buf.length, from);
          text = buf.toString("utf8");
        }
      } finally { closeSync(fd); }
    } catch { /* not written yet */ }
    const [id] = appHellos(text);
    if (id) return id;
    if (Date.now() - t0 > timeoutMs) throw new Error(`the app did not reconnect to the daemon within ${Math.round(timeoutMs / 1000)} s (no hello from it in ${log})`);
    await sleep(100);
  }
}

/** A daemon-side client: seeds chats and watches what the daemon records (straight to the daemon, not through the link). */
export async function connectObserver({ tree, url }) {
  const { DaemonClient } = await import(`${tree}/packages/client/dist/daemon-client.js`);
  const client = new DaemonClient({ url, clientId: `ios-sim-observer-${process.pid}`, clientType: "cli", suppressSendErrors: true });
  await client.connect();
  return client;
}
