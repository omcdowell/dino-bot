import "../../scripts/drop-live-daemon-env.mjs";
import { defineConfig, devices } from "@playwright/test";

// E2E_METRO_PORT is set dynamically by global-setup.ts after finding a free port
// This allows multiple test runs in parallel across different worktrees
const baseURL =
  process.env.E2E_BASE_URL ?? `http://localhost:${process.env.E2E_METRO_PORT ?? "8081"}`;
const relayDeploymentSpec = "**/relay-deployment-reconnect.real.spec.ts";

// Playwright records a trace or video of every test and deletes it when the test passes: most of
// what a local run writes to disk. So neither is on by default; a failure still leaves its error
// and a screenshot. E2E_TRACE=1 records a trace of every test you run, also of those that pass:
//   E2E_TRACE=1 npx playwright test --project=browser e2e/browser/<file>.spec.ts
function traceMode(): "on" | "on-first-retry" | "off" {
  if (process.env.E2E_TRACE === "1") return "on";
  return process.env.CI ? "on-first-retry" : "off";
}

function videoMode(): "on" | "on-first-retry" | "off" {
  if (process.env.E2E_RECORD_VIDEO === "1") return "on";
  return process.env.CI ? "on-first-retry" : "off";
}

// E2E_CHROMIUM_PATH points at another Chromium build on hosts where Playwright cannot install its
// pinned browser (Ubuntu 26.04). E2E_CHROMIUM_ARGS adds space-separated flags (low-memory hosts).
const chromiumPath = process.env.E2E_CHROMIUM_PATH?.trim();
const chromiumArgs = (process.env.E2E_CHROMIUM_ARGS ?? "").split(/\s+/).filter(Boolean);
const launchOptions =
  chromiumPath || chromiumArgs.length > 0
    ? { ...(chromiumPath ? { executablePath: chromiumPath } : {}), args: chromiumArgs }
    : undefined;

export default defineConfig({
  testDir: "./e2e/browser",
  // The workspace packages' dist files are already plain JS, loaded at run time by the e2e helpers
  // (daemon-client-loader.ts). Without this, every worker's ESM loader compiles them through
  // Playwright's shared transform cache, which it writes without a temp file + rename: on a cold
  // cache (a fresh worktree) two workers can race, one reads a half-written module, and the test
  // dies in its first 2 ms with "does not provide an export named …".
  build: { external: ["**/packages/*/dist/**"] },
  globalSetup: "./e2e/support/global-setup.ts",
  // Snapshots here are text of the page, the same on every host: no platform in the file name,
  // or a host without its own recording (a Mac) fails once and then compares with itself.
  snapshotPathTemplate: "{testDir}/{testFilePath}-snapshots/{arg}-{projectName}{ext}",
  timeout: 60_000,
  expect: {
    timeout: 10_000,
  },
  // Files run concurrently, while each worker owns its daemon state. Keeping a
  // spec on one worker avoids repeating its file-level setup across daemons.
  fullyParallel: false,
  workers: Number(process.env.E2E_WORKERS ?? (process.env.CI ? "2" : "1")),
  retries: process.env.CI ? 1 : 0,
  reporter: [["list"]],
  use: {
    baseURL,
    trace: traceMode(),
    screenshot: "only-on-failure",
    video: videoMode(),
    ...(launchOptions ? { launchOptions } : {}),
  },
  projects: [
    {
      name: "browser",
      testIgnore: ["**/*.real.spec.ts"],
      use: { ...devices["Desktop Chrome"], ...(launchOptions ? { launchOptions } : {}) },
    },
    {
      name: "real-provider",
      testMatch: ["**/*.real.spec.ts"],
      testIgnore: [relayDeploymentSpec],
      use: { ...devices["Desktop Chrome"], ...(launchOptions ? { launchOptions } : {}) },
    },
    {
      name: "relay-deployment",
      testMatch: [relayDeploymentSpec],
      use: { ...devices["Desktop Chrome"], ...(launchOptions ? { launchOptions } : {}) },
    },
  ],
  // Note: Metro is started by global-setup.ts on a dynamic port to allow parallel test runs
});
