import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import * as ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";

// Metro here runs without inlineRequires or lazyImports, so every top-level value import is
// evaluated when its module first loads. Expo Router loads a route module when it first
// renders, so the first paint needs the entry, the root layout and the index (splash) route.
// Everything those reach through static imports runs before the user sees anything.
const APP_ROOT = path.resolve(__dirname, "..");
const SRC_ROOT = path.join(APP_ROOT, "src");
// index.ts requires src/app-entry.ts, which this walk of static imports does not follow.
const BOOT_ENTRIES = ["index.ts", "src/app-entry.ts", "src/app/_layout.tsx", "src/app/index.tsx"];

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

type Platform = "ios" | "android" | "web";
const PLATFORMS: readonly Platform[] = ["ios", "android", "web"];

/** The value (not type-only) import/export specifiers of one file. Platform-independent, so each
 * file is read and parsed once however many platforms' graphs reach it. */
const valueSpecifiersByFile = new Map<string, string[]>();
function valueSpecifiers(file: string): string[] {
  const cached = valueSpecifiersByFile.get(file);
  if (cached) return cached;
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    // Only import/export declarations are read, never JSDoc: skipping it makes the parse cheaper.
    { languageVersion: ts.ScriptTarget.Latest, jsDocParsingMode: ts.JSDocParsingMode.ParseNone },
    false,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const specifiers: string[] = [];
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
    const specifier = statement.moduleSpecifier;
    if (!specifier || !ts.isStringLiteral(specifier) || isTypeOnly(statement)) continue;
    specifiers.push(specifier.text);
  }
  valueSpecifiersByFile.set(file, specifiers);
  return specifiers;
}

/** Every package specifier each boot module imports for its value, keyed by importer. */
function bootPackageImports(
  platform: Platform,
  entries: readonly string[] = BOOT_ENTRIES,
): Map<string, string[]> {
  const extensions = extensionsFor(platform);
  const seen = new Set<string>();
  const queue = entries.map((entry) => path.join(APP_ROOT, entry));
  const packages = new Map<string, string[]>();
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const name of valueSpecifiers(file)) {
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
  // The import graphs are built once, here, and the cases below only read them: the cases check
  // WHICH modules first paint imports, never how fast. The work is bounded: each file on the boot
  // graphs (about 750, shared by all three platforms) is read and parsed exactly once, about 1 s
  // on an idle machine. The explicit timeout only covers a shared host under heavy load (the merge
  // train saw single cases take 13.5 s at load ~50 when each case parsed the graph itself).
  const graphs = new Map<Platform, Map<string, string[]>>();
  beforeAll(() => {
    for (const platform of PLATFORMS) graphs.set(platform, bootPackageImports(platform));
  }, 60_000);

  for (const platform of PLATFORMS) {
    it(`load no syntax parser on ${platform}: theme code uses @getpaseo/highlight/themes`, () => {
      const offenders = [...graphs.get(platform)!]
        .filter(([, names]) => names.includes("@getpaseo/highlight"))
        .map(([file]) => path.relative(APP_ROOT, file));
      expect(offenders).toEqual([]);
    });
  }

  it("walks the real boot graph (theme and settings storage are on it)", () => {
    const importers = [...graphs.get("ios")!]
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

  // An unmerged preview that keeps crashing restarts into the built-in JS from src/ota/preview-entry.
  // If index.ts also loaded the app statically, both would set up the native modules at once, and
  // react-native-unistyles crashes on that.
  it("index.ts loads nothing but the preview check before it decides to load the app", () => {
    const names = [...bootPackageImports("ios", ["index.ts"]).values()].flat();
    expect([...new Set(names)].sort()).toEqual(["expo-updates", "react-native"]);
  });
});
