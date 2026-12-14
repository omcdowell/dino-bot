// Dependency audit for the perf freeze suite: unique direct runtime dependencies across the
// shipped packages, and the ones no source file imports (zero-import deps).
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(__dirname, "../..");

const PACKAGE_JSONS = [
  "paseo/packages/server/package.json",
  "paseo/packages/app/package.json",
  "paseo/packages/cli/package.json",
  "paseo/packages/client/package.json",
  "paseo/packages/protocol/package.json",
  "paseo/packages/relay/package.json",
  "paseo/packages/highlight/package.json",
  "paseo/packages/plugin/package.json",
  "paseo/packages/desktop/package.json",
  "plugins/bots/package.json",
  "optchat/package.json",
  "addons/paseo-apns/package.json",
];

const SOURCE_ROOTS = ["paseo/packages", "plugins/bots", "optchat", "addons/paseo-apns"];
const IGNORE_DIRS = new Set([
  "node_modules",
  "dist",
  ".git",
  ".expo",
  "android",
  "ios",
  "vendor",
  "patches",
  "perf",
]);
const SPEC_RE = /(?:from|import|require\()\s*["']([^"'.][^"']*)["']/g;

export interface DependencyAudit {
  directDeps: number;
  zeroImportDeps: string[];
}

export function auditDependencies(): DependencyAudit {
  const deps = new Set<string>();
  for (const rel of PACKAGE_JSONS) {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    for (const name of Object.keys(pkg.dependencies ?? {})) {
      if (!name.startsWith("@getpaseo/")) deps.add(name);
    }
  }

  const imported = new Set<string>();
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (IGNORE_DIRS.has(e.name) || e.name.startsWith(".test-tmp")) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(e.name)) {
        const text = fs.readFileSync(p, "utf8");
        for (const m of text.matchAll(SPEC_RE)) {
          const spec = m[1]!;
          if (spec.startsWith("node:") || spec.startsWith("@/") || spec.startsWith("@server/"))
            continue;
          imported.add(
            spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]!,
          );
        }
      }
    }
  };
  for (const root of SOURCE_ROOTS) walk(path.join(REPO_ROOT, root));

  return {
    directDeps: deps.size,
    zeroImportDeps: [...deps].filter((d) => !imported.has(d)).sort(),
  };
}
