import { afterEach, beforeEach, expect, test } from "vitest";
import { execSync } from "child_process";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import path from "path";
import { highlightCode, type HighlightToken } from "@getpaseo/highlight";
import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";
import type { ParsedDiffFile } from "../utils/diff-highlighter.js";

const TMP = path.resolve(".test-tmp-checkout-diff-highlight");

// A 10,000-line TypeScript file: every line is distinct, with strings, comments and keywords.
function bigModule(): string[] {
  const lines = ["// Generated module for the diff highlight test."];
  for (let i = 0; lines.length < 10_000; i++) {
    lines.push(
      `export function value${i}(input: number): string {`,
      `  const label = "item ${i}"; // ${i}`,
      `  return \`\${label}:\${input * ${i}}\`;`,
      "}",
    );
  }
  lines.length = 10_000;
  return lines;
}

interface SideLine {
  side: "old" | "new";
  lineNumber: number;
  tokens: HighlightToken[] | undefined;
}

// Every add/remove/context line of the diff, with the line number it has in its file.
function sideLines(file: ParsedDiffFile): SideLine[] {
  const out: SideLine[] = [];
  for (const hunk of file.hunks) {
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    for (const line of hunk.lines) {
      if (line.type === "header") continue;
      if (line.type === "remove") {
        out.push({ side: "old", lineNumber: oldLine++, tokens: line.tokens });
      } else if (line.type === "add") {
        out.push({ side: "new", lineNumber: newLine++, tokens: line.tokens });
      } else {
        out.push({ side: "new", lineNumber: newLine, tokens: line.tokens });
        oldLine++;
        newLine++;
      }
    }
  }
  return out;
}

let ctx: DaemonTestContext;

beforeEach(async () => {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
  ctx = await createDaemonTestContext();
});

afterEach(async () => {
  await ctx.cleanup();
  rmSync(TMP, { recursive: true, force: true });
}, 60000);

test("highlights a two-hunk diff of a 10,000-line file with the colours of the whole file", async ({
  annotate,
}) => {
  const cwd = path.join(TMP, "repo");
  mkdirSync(cwd);
  execSync("git init -b main", { cwd, stdio: "pipe" });
  // Git does not check the address: a plain word keeps an e-mail address out of the tree.
  execSync("git config user.email test", { cwd, stdio: "pipe" });
  execSync("git config user.name 'Test'", { cwd, stdio: "pipe" });

  const oldLines = bigModule();
  writeFileSync(path.join(cwd, "module.ts"), `${oldLines.join("\n")}\n`);
  execSync("git add module.ts", { cwd, stdio: "pipe" });
  execSync("git -c commit.gpgsign=false commit -m base", { cwd, stdio: "pipe" });

  // One change near the top, one near the end: two hunks 9,700 lines apart.
  const newLines = [...oldLines];
  newLines[150] = '  const label = "changed near the top"; /* edited */';
  newLines[9_850] = "  return `changed near the end: ${input}`;";

  const subscription = ctx.client.observeCheckoutDiff(cwd, { mode: "uncommitted" });
  const initial = await subscription.ready;
  expect(initial.error).toBeNull();

  const started = performance.now();
  const update = new Promise<ParsedDiffFile[]>((resolve) => {
    const unsubscribe = ctx.client.on("checkout_diff_update", (message) => {
      if (message.type !== "checkout_diff_update") return;
      if (message.payload.subscriptionId !== initial.subscriptionId) return;
      if (!message.payload.files.some((file) => file.path === "module.ts")) return;
      unsubscribe();
      resolve(message.payload.files);
    });
  });
  writeFileSync(path.join(cwd, "module.ts"), `${newLines.join("\n")}\n`);
  const files = await update;
  // The time from the write to the highlighted diff, watcher debounce included.
  const elapsed = Math.round(performance.now() - started);
  await annotate(`two-hunk diff of a 10,000-line file in ${elapsed} ms`);
  expect(elapsed).toBeLessThan(20_000);

  const file = files.find((entry) => entry.path === "module.ts")!;
  expect(file.hunks).toHaveLength(2);
  expect(file.additions).toBe(2);
  expect(file.deletions).toBe(2);

  const oldTokens = highlightCode(`${oldLines.join("\n")}\n`, "module.ts");
  const newTokens = highlightCode(`${newLines.join("\n")}\n`, "module.ts");
  const lines = sideLines(file);
  expect(lines.length).toBeGreaterThan(8);
  for (const line of lines) {
    const expected = (line.side === "old" ? oldTokens : newTokens)[line.lineNumber - 1];
    expect({ ...line, tokens: line.tokens }).toEqual({ ...line, tokens: expected });
  }

  await subscription.release();
}, 120000);
