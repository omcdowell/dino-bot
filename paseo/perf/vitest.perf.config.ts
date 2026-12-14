// Config for the perf freeze suite (perf/perf.mjs). Starts from the app's vitest config (the
// React Native web aliases, inlined deps and plugins the app modules need), adds the server alias,
// and runs only perf/*.perf.ts in one forked worker so nothing competes for the CPU.
import path from "node:path";
import { defineConfig } from "vitest/config";
import app from "../packages/app/vitest.config";

const appDir = path.resolve(__dirname, "../packages/app");
const { projects: _projects, ...appTest } = app.test ?? {};
const appAliases = Array.isArray(app.resolve?.alias) ? app.resolve.alias : [];

export default defineConfig({
  ...app,
  root: path.resolve(__dirname, ".."),
  resolve: {
    ...app.resolve,
    alias: [
      { find: "@server", replacement: path.resolve(__dirname, "../packages/server/src") },
      ...appAliases,
    ],
  },
  test: {
    ...appTest,
    include: ["perf/**/*.perf.ts"],
    exclude: [],
    setupFiles: [path.join(appDir, "vitest.setup.ts")],
    fileParallelism: false,
    maxWorkers: 1,
  },
});
