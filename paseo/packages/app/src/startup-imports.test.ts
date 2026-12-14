import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";

// Metro here runs without inlineRequires or lazyImports, so every top-level value import is
// evaluated when its module first loads. Expo Router loads a route module when it first
// renders, so the first paint needs the entry, the root layout and the index (splash) route.
// Everything those reach through static imports runs before the user sees anything.
const APP_ROOT = path.resolve(__dirname, "..");
const SRC_ROOT = path.join(APP_ROOT, "src");
const BOOT_ENTRIES = ["index.ts", "src/app/_layout.tsx", "src/app/index.tsx"];

function extensionsFor(platform: "ios" | "android" | "web"): string[] {
  const variants = platform === "web" ? ["web"] : [platform, "native"];
  return [...variants.flatMap((v) => [`.${v}.tsx`, `.${v}.ts`]), ".tsx", ".ts", ".js"];
}

function resolveLocal(base: string, extensions: string[], importer: string): string | null {
  for (const candidate of [base, path.join(base, "index")]) {
    for (const ext of extensions) {
      const file = candidate + ext;
      // `x.native.ts` re-exporting "./x" means the shared base file, as Metro resolves it.
      if (file === importer) continue;
      if (existsSync(file)) return file;
    }
  }
  return null;
}

function isTypeOnly(statement: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  if (ts.isExportDeclaration(statement)) {
    if (statement.isTypeOnly) return true;
    const clause = statement.exportClause;
    return !!clause && ts.isNamedExports(clause) && clause.elements.length > 0
      ? clause.elements.every((e) => e.isTypeOnly)
      : false;
  }
  const clause = statement.importClause;
  if (!clause) return false; // side-effect import
  if (clause.isTypeOnly) return true;
  if (clause.name) return false;
  const bindings = clause.namedBindings;
  return !!bindings && ts.isNamedImports(bindings) && bindings.elements.length > 0
    ? bindings.elements.every((e) => e.isTypeOnly)
    : false;
}

/** Every package specifier each boot module imports for its value, keyed by importer. */
function bootPackageImports(platform: "ios" | "android" | "web"): Map<string, string[]> {
  const extensions = extensionsFor(platform);
  const seen = new Set<string>();
  const queue = BOOT_ENTRIES.map((entry) => path.join(APP_ROOT, entry));
  const packages = new Map<string, string[]>();
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      false,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
      const specifier = statement.moduleSpecifier;
      if (!specifier || !ts.isStringLiteral(specifier) || isTypeOnly(statement)) continue;
      const name = specifier.text;
      let base: string | null = null;
      if (name.startsWith(".")) base = path.resolve(path.dirname(file), name);
      else if (name.startsWith("@/")) base = path.join(SRC_ROOT, name.slice(2));
      if (base === null) {
        packages.set(file, [...(packages.get(file) ?? []), name]);
        continue;
      }
      const resolved = resolveLocal(base, extensions, file);
      if (resolved) queue.push(resolved);
    }
  }
  return packages;
}

describe("first-paint imports", () => {
  for (const platform of ["ios", "android", "web"] as const) {
    it(`load no syntax parser on ${platform}: theme code uses @getpaseo/highlight/themes`, () => {
      const offenders = [...bootPackageImports(platform)]
        .filter(([, names]) => names.includes("@getpaseo/highlight"))
        .map(([file]) => path.relative(APP_ROOT, file));
      expect(offenders).toEqual([]);
    });
  }

  it("walks the real boot graph (theme and settings storage are on it)", () => {
    const importers = [...bootPackageImports("ios")]
      .filter(([, names]) => names.includes("@getpaseo/highlight/themes"))
      .map(([file]) => path.relative(APP_ROOT, file))
      .sort();
    expect(importers).toEqual(
      expect.arrayContaining([
        "src/appearance/apply.ts",
        "src/hooks/use-settings/storage.ts",
        "src/styles/theme.ts",
      ]),
    );
  });
});
