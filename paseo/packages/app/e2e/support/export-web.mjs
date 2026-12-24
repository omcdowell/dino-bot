// The production web export the browser suite runs against. global-setup.ts runs this per suite; run
// by hand it makes one to keep, for several runs of the same commit:
//   node e2e/support/export-web.mjs <new folder>
//   E2E_WEB_DIST=<that folder> npx playwright test --project=browser
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (!process.argv[2]) throw new Error("usage: node e2e/support/export-web.mjs <new folder>");
const distDir = path.resolve(process.argv[2]);

// The export gets a Metro cache of its own: Metro's transform cache under the shared temp dir does
// not key on the build flavour (release-flavour.js), so it can hand back another build's inlined
// app config. React DOM's profiling build keeps <Profiler> reporting (metro.config.cjs).
const cacheDir = mkdtempSync(path.join(os.tmpdir(), "paseo-e2e-export-cache-"));
try {
  const expo = createRequire(import.meta.url).resolve("expo/bin/cli");
  const { status, error } = spawnSync(
    process.execPath,
    [expo, "export", "--platform", "web", "--output-dir", distDir],
    {
      cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."),
      env: { ...process.env, TMPDIR: cacheDir, PASEO_WEB_REACT_PROFILING: "1" },
      stdio: "inherit",
    },
  );
  if (error) throw error;
  process.exitCode = status ?? 1;
} finally {
  rmSync(cacheDir, { recursive: true, force: true });
}
