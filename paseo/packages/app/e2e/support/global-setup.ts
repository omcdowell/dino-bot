import { warmMetro } from "./metro-warmup.mjs";
export { warmMetro } from "./metro-warmup.mjs";
import { spawn, type ChildProcess } from "node:child_process";
import { killProcessTree } from "./helpers/spawn-node";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import dotenv from "dotenv";

export interface WaitForServerOptions {
  host?: string;
  timeoutMs?: number;
  label: string;
  childProcess?: ChildProcess | null;
  getRecentOutput?: () => string;
}

type ServerProbe = (host: string, port: number) => Promise<void>;

const RESERVED_LOCAL_PORTS = new Set([
  6767, // Installed daemon.
  6768, // Developer daemon.
  61680, // OpenCode's default local server.
]);

function createLineBuffer(maxLines = 120): { add: (line: string) => void; dump: () => string } {
  const lines: string[] = [];
  return {
    add(line) {
      lines.push(line);
      if (lines.length > maxLines) lines.shift();
    },
    dump: () => lines.join("\n"),
  };
}

function formatRecentOutput(getRecentOutput?: () => string): string {
  const output = getRecentOutput?.().trim();
  return output ? `\nRecent output:\n${output}` : "";
}

async function getAvailablePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to acquire port")));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}

async function getAvailableE2EPort(): Promise<number> {
  for (;;) {
    const port = await getAvailablePort();
    if (!RESERVED_LOCAL_PORTS.has(port)) return port;
  }
}

async function connectToServer(host: string, port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = net.connect(port, host, () => {
      socket.end();
      resolve();
    });
    socket.setTimeout(1_000, () => {
      socket.destroy();
      reject(new Error(`Connection timed out to ${host}:${port}`));
    });
    socket.on("error", reject);
  });
}

async function waitForServer(
  port: number,
  options: WaitForServerOptions,
  probe: ServerProbe = connectToServer,
): Promise<void> {
  const { host = "127.0.0.1", timeoutMs = 15_000, label, childProcess, getRecentOutput } = options;
  const deadline = Date.now() + timeoutMs;
  let lastConnectionError: unknown = null;

  while (Date.now() < deadline) {
    if (childProcess?.exitCode !== null && childProcess?.exitCode !== undefined) {
      const signal = childProcess.signalCode ? `, signal ${childProcess.signalCode}` : "";
      throw new Error(
        `${label} exited before listening on ${host}:${port} (exit code ${childProcess.exitCode}${signal}).${formatRecentOutput(getRecentOutput)}`,
      );
    }
    try {
      await probe(host, port);
      return;
    } catch (error) {
      lastConnectionError = error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  const reason =
    lastConnectionError instanceof Error
      ? ` Last connection error: ${lastConnectionError.message}`
      : "";
  throw new Error(
    `${label} did not start on ${host}:${port} within ${timeoutMs}ms.${reason}${formatRecentOutput(getRecentOutput)}`,
  );
}

async function probeMetro(host: string, port: number): Promise<void> {
  const response = await fetch(`http://${host}:${port}/status`, {
    signal: AbortSignal.timeout(1_000),
  });
  const body = (await response.text()).trim();
  if (response.status !== 200 || body !== "packager-status:running") {
    throw new Error(
      `Expected Metro status on ${host}:${port}, received HTTP ${response.status}: ${JSON.stringify(body.slice(0, 200))}`,
    );
  }
}

export async function waitForMetro(port: number, options: WaitForServerOptions): Promise<void> {
  await waitForServer(port, options, probeMetro);
}

const APP_DIR = path.resolve(__dirname, "../..");

function webPlatformEnvironment(): Record<string, string> {
  return process.env.E2E_DESKTOP_RUNTIME === "1" ? { PASEO_WEB_PLATFORM: "electron" } : {};
}

function pipeChildOutput(
  child: ChildProcess,
  buffer: ReturnType<typeof createLineBuffer>,
  prefix: string,
): void {
  const log = (chunk: Buffer, stream: "stdout" | "stderr") => {
    for (const line of chunk.toString().split("\n").filter(Boolean)) {
      buffer.add(`[${stream}] ${line}`);
      console[stream === "stdout" ? "log" : "error"](`[${prefix}] ${line}`);
    }
  };
  child.stdout?.on("data", (chunk: Buffer) => log(chunk, "stdout"));
  child.stderr?.on("data", (chunk: Buffer) => log(chunk, "stderr"));
}

function startMetro(port: number, buffer: ReturnType<typeof createLineBuffer>): ChildProcess {
  const appDir = APP_DIR;
  const expoCli = require.resolve("expo/bin/cli");
  // Spawns Node directly to bypass Windows .cmd shim execution restrictions without shell: true.
  // E2E_METRO_MAX_WORKERS caps Metro's transform workers on hosts short of memory.
  const maxWorkers = process.env.E2E_METRO_MAX_WORKERS;
  const args = [expoCli, "start", "--web", "--port", String(port)];
  if (maxWorkers) args.push("--max-workers", maxWorkers);
  const child = spawn(process.execPath, args, {
    cwd: appDir,
    env: { ...process.env, BROWSER: "none", ...webPlatformEnvironment() },
    stdio: ["ignore", "pipe", "pipe"],
    detached: false,
  });
  pipeChildOutput(child, buffer, "metro");
  return child;
}

// The suite runs against a production web export by default: Metro's development bundle (about
// 5 MB, development React) takes about 3 s to load and evaluate on every navigation, and every
// test starts in a fresh browser context, so a production export roughly halves the suite.
// The export gets a Metro cache of its own: Metro's transform cache under the shared temp dir
// does not key on the build flavour (release-flavour.js), so it can hand back another build's
// inlined app config. React DOM's profiling build keeps <Profiler> reporting (metro.config.cjs).
async function exportWebApp(): Promise<{ distDir: string; cleanup: () => Promise<void> }> {
  const workDir = await mkdtemp(path.join(os.tmpdir(), "paseo-e2e-web-export-"));
  const cacheDir = path.join(workDir, "tmp");
  const distDir = path.join(workDir, "dist");
  const cleanup = () => rm(workDir, { recursive: true, force: true });
  await mkdir(cacheDir, { recursive: true });
  const output = createLineBuffer();
  const started = Date.now();
  const child = spawn(
    process.execPath,
    [require.resolve("expo/bin/cli"), "export", "--platform", "web", "--output-dir", distDir],
    {
      cwd: APP_DIR,
      env: {
        ...process.env,
        ...webPlatformEnvironment(),
        TMPDIR: cacheDir,
        PASEO_WEB_REACT_PROFILING: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  pipeChildOutput(child, output, "export");
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (exitCode) => resolve(exitCode));
    });
    if (code !== 0) {
      throw new Error(`expo export failed (exit code ${code}).${formatRecentOutput(output.dump)}`);
    }
  } catch (error) {
    await cleanup();
    throw error;
  }
  console.log(`[e2e] Web export built in ${Math.round((Date.now() - started) / 1000)}s`);
  return { distDir, cleanup };
}

const STATIC_CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

// E2E_WEB_DIST serves a prebuilt `expo export --platform web` directory instead of starting
// Metro. Bundling the app takes ~3 GB cold; serving the export takes almost nothing, so
// hosts short of memory build once (in its own capped job) and test against the files.
// bundlePort: a Metro server that answers *.bundle requests, for specs that compile a fixture
// entry point of their own (root-error-recovery's recovery-app).
async function startStaticWebServer(
  distDir: string,
  port: number,
  bundlePort?: number,
): Promise<http.Server> {
  const root = path.resolve(distDir);
  const indexHtml = path.join(root, "index.html");
  if (!existsSync(indexHtml)) throw new Error(`Web export has no index.html: ${root}`);
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname === "/status") {
      response.end("packager-status:running");
      return;
    }
    if (bundlePort && /\.(bundle|map)$/.test(url.pathname)) {
      proxyToMetro(request, response, bundlePort);
      return;
    }
    let filePath = path.join(root, decodeURIComponent(url.pathname));
    if (!filePath.startsWith(root)) filePath = indexHtml;
    const info = await stat(filePath).catch(() => null);
    // Single-page app: unknown routes get index.html, like Metro's web dev server.
    if (!info?.isFile()) filePath = indexHtml;
    response.writeHead(200, {
      "content-type":
        STATIC_CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream",
      "cache-control": "no-cache",
    });
    createReadStream(filePath).pipe(response);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  return server;
}

function proxyToMetro(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  metroPort: number,
): void {
  const upstream = http.request(
    {
      host: "127.0.0.1",
      port: metroPort,
      path: request.url,
      method: request.method,
      headers: request.headers,
    },
    (metroResponse) => {
      response.writeHead(metroResponse.statusCode ?? 502, metroResponse.headers);
      metroResponse.pipe(response);
    },
  );
  upstream.on("error", (error) => {
    if (!response.headersSent) response.writeHead(502);
    response.end(`Metro proxy error: ${error.message}`);
  });
  request.pipe(upstream);
}

async function loadHarnessEnvironment(repoRoot: string): Promise<void> {
  const envTestPath = path.join(repoRoot, ".env.test");
  if (existsSync(envTestPath)) dotenv.config({ path: envTestPath });
}

export default async function globalSetup() {
  if (process.env.PASEO_REPLICA_CACHE_MEASUREMENT === "1") {
    if (!process.env.PASEO_REPLICA_CACHE_MEASUREMENT_URL) {
      throw new Error("PASEO_REPLICA_CACHE_MEASUREMENT_URL must be set for live measurement");
    }
    return;
  }
  const repoRoot = path.resolve(__dirname, "../../../..");
  await loadHarnessEnvironment(repoRoot);

  const metroPort = await getAvailableE2EPort();
  const webDist = process.env.E2E_WEB_DIST?.trim();
  if (webDist) {
    const server = await startStaticWebServer(webDist, metroPort);
    process.env.E2E_METRO_PORT = String(metroPort);
    console.log(`[e2e] Serving prebuilt web export ${webDist} on port ${metroPort} (no Metro)`);
    return async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    };
  }
  // E2E_METRO=1 serves the app from Metro's development server (development React, readable
  // stacks) instead of a production export.
  if (process.env.E2E_METRO === "1") return startMetroApp(metroPort);
  return startExportedApp(metroPort);
}

async function startMetroServer(port: number, warm: boolean): Promise<ChildProcess> {
  const metroOutput = createLineBuffer();
  let metroProcess: ChildProcess | null = null;
  try {
    metroProcess = startMetro(port, metroOutput);
    await waitForMetro(port, {
      label: "Metro web server",
      timeoutMs: 120_000,
      childProcess: metroProcess,
      getRecentOutput: metroOutput.dump,
    });
    if (warm) await warmMetro(port);
    return metroProcess;
  } catch (error) {
    await killProcessTree(metroProcess);
    throw error;
  }
}

async function startMetroApp(metroPort: number): Promise<() => Promise<void>> {
  const metroProcess = await startMetroServer(metroPort, true);
  process.env.E2E_METRO_PORT = String(metroPort);
  console.log(`[e2e] Metro warmed on port ${metroPort}`);
  return async () => {
    await killProcessTree(metroProcess);
    console.log("[e2e] Metro stopped");
  };
}

// The app comes from the export; Metro stays up, unwarmed, for the few *.bundle requests of
// specs with their own entry point.
async function startExportedApp(port: number): Promise<() => Promise<void>> {
  const exported = await exportWebApp();
  let metroProcess: ChildProcess | null = null;
  let server: http.Server | null = null;
  const stop = async () => {
    server?.closeAllConnections();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    await killProcessTree(metroProcess);
    await exported.cleanup();
  };
  try {
    const bundlePort = await getAvailableE2EPort();
    metroProcess = await startMetroServer(bundlePort, false);
    server = await startStaticWebServer(exported.distDir, port, bundlePort);
  } catch (error) {
    await stop();
    throw error;
  }
  process.env.E2E_METRO_PORT = String(port);
  console.log(`[e2e] Serving the web export on port ${port}`);
  return stop;
}
