#!/usr/bin/env npx tsx

/**
 * CLI cold start: the CLI imports only the command that runs.
 *
 * - `paseo --version` loads the version resolver and nothing else, and starts within a budget
 *   over a bare `node` start (the cli.version metric of perf/).
 * - `--help` of every command is byte-identical to tests/fixtures/help-snapshot.json, taken from
 *   the eager CLI before lazy command loading.
 * - `paseo ls --json` runs against a real test daemon.
 */

import assert from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createCli } from "../src/cli.ts";
import { runPaseoCli, startTestDaemon } from "./helpers/test-daemon.ts";

console.log("=== CLI Cold Start Tests ===\n");

const CLI_ENTRY = join(import.meta.dirname, "..", "dist", "index.js");
const SNAPSHOT = join(import.meta.dirname, "fixtures", "help-snapshot.json");
// `paseo --version` may take this much longer than `node -e 0` (fastest of 5 each). The eager
// CLI took about 450 ms more; the lazy one takes about 20 ms more.
const VERSION_BUDGET_OVER_BARE_NODE_MS = 60;

const cleanEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PASEO_"))),
  NO_COLOR: "1",
};

function fastestMs(args: string[], runs = 5): number {
  let fastest = Number.POSITIVE_INFINITY;
  for (let run = 0; run < runs; run += 1) {
    const start = process.hrtime.bigint();
    const result = spawnSync(process.execPath, args, { env: cleanEnv, encoding: "utf8" });
    const elapsed = Number(process.hrtime.bigint() - start) / 1e6;
    assert.strictEqual(result.status, 0, `${args.join(" ")} failed: ${result.stderr}`);
    fastest = Math.min(fastest, elapsed);
  }
  return fastest;
}

{
  console.log("Test 1: paseo --version loads only the version resolver");
  const counter = `
    import { registerHooks } from "node:module";
    let loaded = 0;
    registerHooks({ load(url, context, next) { loaded += 1; return next(url, context); } });
    process.argv.splice(1, 0, ${JSON.stringify(CLI_ENTRY)});
    await import(${JSON.stringify(CLI_ENTRY)});
    process.on("exit", () => process.stderr.write("modules " + loaded + "\\n"));
  `;
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", counter, "--", "--version"],
    { env: cleanEnv, encoding: "utf8" },
  );
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /^\d+\.\d+\.\d+\S*\n$/);
  const modules = Number(/modules (\d+)/.exec(result.stderr)?.[1]);
  // index.js, version.js, package.json
  assert(modules <= 3, `paseo --version loaded ${modules} modules`);
  console.log(`✓ ${modules} modules\n`);
}

{
  console.log("Test 2: paseo --version starts within budget");
  const bare = fastestMs(["-e", "0"]);
  const version = fastestMs([CLI_ENTRY, "--version"]);
  console.log(`  bare node ${bare.toFixed(1)} ms, paseo --version ${version.toFixed(1)} ms`);
  assert(
    version - bare <= VERSION_BUDGET_OVER_BARE_NODE_MS,
    `paseo --version took ${(version - bare).toFixed(1)} ms over bare node (budget ${VERSION_BUDGET_OVER_BARE_NODE_MS} ms)`,
  );
  console.log("✓ within budget\n");
}

{
  console.log("Test 3: --help of every command matches the snapshot");
  const snapshot = JSON.parse(readFileSync(SNAPSHOT, "utf8")) as Record<string, string>;
  const paths: string[][] = [];
  const walk = (command: Awaited<ReturnType<typeof createCli>>, prefix: string[]) => {
    for (const child of command.commands) {
      const path = [...prefix, child.name()];
      paths.push(path);
      walk(child, path);
    }
  };
  walk(await createCli(), []);
  const cases = [
    "--help",
    "help",
    ...paths.map((path) => [...path, "--help"].join(" ")),
    ...paths.filter((path) => path.length === 1).map((path) => `help ${path[0]}`),
  ];
  assert.deepStrictEqual(
    [...cases].sort(),
    Object.keys(snapshot).sort(),
    "the command tree changed: update tests/fixtures/help-snapshot.json with it",
  );

  const run = (args: string) =>
    new Promise<{ args: string; code: number | null; out: string; err: string }>((resolve) => {
      const child = spawn(process.execPath, [CLI_ENTRY, ...args.split(" ")], {
        env: { ...cleanEnv, COLUMNS: "100" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.stderr.on("data", (chunk) => (err += chunk));
      child.on("close", (code) => resolve({ args, code, out, err }));
    });
  const mismatches: string[] = [];
  for (let index = 0; index < cases.length; index += 8) {
    const results = await Promise.all(cases.slice(index, index + 8).map(run));
    for (const result of results) {
      if (result.code !== 0 || result.err !== "" || result.out !== snapshot[result.args]) {
        mismatches.push(`paseo ${result.args} (exit ${result.code}) ${result.err}`);
      }
    }
  }
  assert.deepStrictEqual(mismatches, [], "help output differs from the snapshot");
  console.log(`✓ ${cases.length} help outputs identical\n`);
}

{
  console.log("Test 4: paseo ls --json against a test daemon");
  const daemon = await startTestDaemon();
  try {
    const result = await runPaseoCli(daemon, [
      "ls",
      "--json",
      "--host",
      daemon.wsUrl.replace("ws://", ""),
    ]);
    assert.strictEqual(result.exitCode, 0, `ls failed: ${result.stderr}`);
    assert.deepStrictEqual(JSON.parse(result.stdout), []);
    console.log("✓ ls --json lists no agents\n");
  } finally {
    await daemon.stop();
  }
}

console.log("=== All CLI cold start tests passed ===");
