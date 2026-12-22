import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { HighlightToken } from "@getpaseo/highlight";

type Highlighter = typeof import("@getpaseo/highlight");
let highlighterLoad: Promise<Highlighter> | null = null;

// The highlighter's grammars cost ~30 MB of daemon memory: load them with the first diff.
function loadHighlighter(): Promise<Highlighter> {
  highlighterLoad ??= import("@getpaseo/highlight");
  return highlighterLoad;
}

const MAX_DIFF_HIGHLIGHT_LINE_CHARS = 10_000;

export interface DiffLine {
  type: "add" | "remove" | "context" | "header";
  content: string;
  tokens?: HighlightToken[];
}

export interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

export interface ParsedDiffFile {
  path: string;
  isNew: boolean;
  isDeleted: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  status?: "ok" | "too_large" | "binary";
}

interface HighlightDiffWithFileContentOptions {
  oldFileContent?: string | null;
  newFileContent?: string | null;
}

interface ParseAndHighlightDiffOptions {
  getOldFileContent?: (file: ParsedDiffFile) => Promise<string | null>;
  getNewFileContent?: (file: ParsedDiffFile) => Promise<string | null>;
}

/**
 * Parse a unified diff into structured data
 */
// Git's default patch headers use paired a/path and b/path prefixes, while
// diff.noprefix emits plain paths that may legitimately start with a/ or b/.
function usesDiffPathPrefixes(oldPath: string, newPath: string): boolean {
  return oldPath.startsWith("a/") && newPath.startsWith("b/");
}

function extractPathFromMetadata(lines: string[], prefix: "--- " | "+++ "): string | null {
  const line = lines.find((candidate) => candidate.startsWith(prefix));
  if (!line) {
    return null;
  }

  const path = line.slice(prefix.length).replace(/\t.*$/, "").trimEnd();
  return path === "/dev/null" ? null : path;
}

function extractPathFromDiffHeader(lines: string[]): string {
  const firstLine = lines[0] ?? "";
  const prefixedPathMatch = firstLine.match(/^a\/(.+) b\/(.+)$/);
  if (prefixedPathMatch) {
    return prefixedPathMatch[2];
  }

  const metadataPath =
    extractPathFromMetadata(lines, "+++ ") ?? extractPathFromMetadata(lines, "--- ");
  if (metadataPath) {
    return metadataPath;
  }

  const pathMatch = firstLine.match(/^(\S+)\s+(\S+)$/);
  if (pathMatch) {
    const [, oldPath, newPath] = pathMatch;
    const path = newPath === "/dev/null" ? oldPath : newPath;
    return usesDiffPathPrefixes(oldPath, newPath) ? path.slice(2) : path;
  }
  return "unknown";
}

function isMetadataLine(line: string): boolean {
  return (
    line.startsWith("index ") ||
    line.startsWith("--- ") ||
    line.startsWith("+++ ") ||
    line.startsWith("new file mode") ||
    line.startsWith("deleted file mode")
  );
}

function parseHunkHeader(line: string): DiffHunk | null {
  const hunkMatch = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
  if (!hunkMatch) return null;
  return {
    oldStart: parseInt(hunkMatch[1], 10),
    oldCount: parseInt(hunkMatch[2] ?? "1", 10),
    newStart: parseInt(hunkMatch[3], 10),
    newCount: parseInt(hunkMatch[4] ?? "1", 10),
    lines: [{ type: "header", content: line.match(/^(@@ .+? @@)/)?.[1] ?? line }],
  };
}

interface ParsedSectionBody {
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
}

function parseSectionBody(lines: string[]): ParsedSectionBody {
  const hunks: DiffHunk[] = [];
  let currentHunk: DiffHunk | null = null;
  let additions = 0;
  let deletions = 0;

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];

    if (isMetadataLine(line)) continue;

    const newHunk = parseHunkHeader(line);
    if (newHunk) {
      if (currentHunk) hunks.push(currentHunk);
      currentHunk = newHunk;
      continue;
    }

    if (!currentHunk) continue;

    if (line.startsWith("+")) {
      currentHunk.lines.push({ type: "add", content: line.slice(1) });
      additions++;
    } else if (line.startsWith("-")) {
      currentHunk.lines.push({ type: "remove", content: line.slice(1) });
      deletions++;
    } else if (line.startsWith(" ")) {
      currentHunk.lines.push({ type: "context", content: line.slice(1) });
    } else if (line.length > 0 && !line.startsWith("\\")) {
      currentHunk.lines.push({ type: "context", content: line });
    }
  }

  if (currentHunk) hunks.push(currentHunk);

  return { hunks, additions, deletions };
}

export function parseDiff(diffText: string): ParsedDiffFile[] {
  if (!diffText || diffText.trim().length === 0) {
    return [];
  }

  const files: ParsedDiffFile[] = [];
  const fileSections = diffText.split(/^diff --git /m).filter(Boolean);

  for (const section of fileSections) {
    const lines = section.split("\n");

    const isNew = section.includes("new file mode") || section.includes("--- /dev/null");
    const isDeleted = section.includes("deleted file mode") || section.includes("+++ /dev/null");
    const path = extractPathFromDiffHeader(lines);

    const { hunks, additions, deletions } = parseSectionBody(lines);

    files.push({ path, isNew, isDeleted, additions, deletions, hunks });
  }

  return files;
}

/**
 * Reconstruct the "new" version of a file from diff hunks.
 * Returns a map of new line numbers to their content.
 */
export function reconstructNewFile(hunks: DiffHunk[]): Map<number, string> {
  const lines = new Map<number, string>();

  for (const hunk of hunks) {
    let newLineNum = hunk.newStart;

    for (const line of hunk.lines) {
      if (line.type === "header") continue;

      if (line.type === "add" || line.type === "context") {
        lines.set(newLineNum, line.content);
        newLineNum++;
      }
    }
  }

  return lines;
}

/**
 * Reconstruct the "old" version of a file from diff hunks.
 * Returns a map of old line numbers to their content.
 */
export function reconstructOldFile(hunks: DiffHunk[]): Map<number, string> {
  const lines = new Map<number, string>();

  for (const hunk of hunks) {
    let oldLineNum = hunk.oldStart;

    for (const line of hunk.lines) {
      if (line.type === "header") continue;

      if (line.type === "remove" || line.type === "context") {
        lines.set(oldLineNum, line.content);
        oldLineNum++;
      }
    }
  }

  return lines;
}

// Blank lines put between two hunks in place of the lines the diff does not show. One keeps the
// hunks apart; padding the whole gap (one "" per missing line) made a hunk at line 9,000 cost a
// 9,000-line highlight, and blank lines carry no syntax context.
const MAX_GAP_LINES = 1;

interface SparseFileContent {
  content: string;
  /** Line number in the file -> line index in `content`. */
  indexByLine: Map<number, number>;
}

function buildSparseFileContent(lineMap: Map<number, string>): SparseFileContent {
  const indexByLine = new Map<number, number>();
  const lines: string[] = [];
  let previous: number | null = null;
  for (const lineNumber of Array.from(lineMap.keys()).sort((a, b) => a - b)) {
    if (previous !== null) {
      const gap = Math.min(lineNumber - previous - 1, MAX_GAP_LINES);
      for (let i = 0; i < gap; i++) lines.push("");
    }
    indexByLine.set(lineNumber, lines.length);
    lines.push(lineMap.get(lineNumber) ?? "");
    previous = lineNumber;
  }
  return { content: lines.join("\n"), indexByLine };
}

function hasOversizedLine(content: string): boolean {
  let lineStart = 0;
  for (let index = 0; index <= content.length; index++) {
    if (index !== content.length && content.charCodeAt(index) !== 10) continue;
    if (index - lineStart > MAX_DIFF_HIGHLIGHT_LINE_CHARS) return true;
    lineStart = index + 1;
  }
  return false;
}

function hasOversizedDiffLine(file: ParsedDiffFile): boolean {
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.content.length > MAX_DIFF_HIGHLIGHT_LINE_CHARS) return true;
    }
  }
  return false;
}

function buildReconstructedTokenLookup(
  highlighter: Highlighter,
  lineMap: Map<number, string>,
  path: string,
): Map<number, HighlightToken[]> {
  const lookup = new Map<number, HighlightToken[]>();
  if (lineMap.size === 0) return lookup;

  const { content, indexByLine } = buildSparseFileContent(lineMap);
  const highlighted = highlighter.highlightCode(content, path);
  for (const [lineNumber, index] of indexByLine) {
    const tokens = highlighted[index];
    if (tokens) lookup.set(lineNumber, tokens);
  }
  return lookup;
}

function buildFullFileTokenLookup(
  highlighter: Highlighter,
  fileContent: string,
  path: string,
): Map<number, HighlightToken[]> | null {
  if (hasOversizedLine(fileContent)) return null;

  const lookup = new Map<number, HighlightToken[]>();
  const highlighted = highlighter.highlightCode(fileContent, path);

  for (let i = 0; i < highlighted.length; i++) {
    lookup.set(i + 1, highlighted[i]);
  }

  return lookup;
}

/**
 * Apply syntax highlighting to diff hunks using reconstructed file content.
 * This is the fallback when actual file content is not available.
 */
export async function highlightDiffFromHunks(file: ParsedDiffFile): Promise<ParsedDiffFile> {
  const highlighter = await loadHighlighter();
  if (!highlighter.isLanguageSupported(file.path) || hasOversizedDiffLine(file)) {
    return file;
  }

  return applyTokensToHunks(
    file,
    buildReconstructedTokenLookup(highlighter, reconstructNewFile(file.hunks), file.path),
    buildReconstructedTokenLookup(highlighter, reconstructOldFile(file.hunks), file.path),
  );
}

/**
 * Apply syntax highlighting to diff hunks using actual file content.
 * This provides better context for the parser.
 */
export async function highlightDiffWithFileContent(
  file: ParsedDiffFile,
  cwd: string,
  options: HighlightDiffWithFileContentOptions = {},
): Promise<ParsedDiffFile> {
  const highlighter = await loadHighlighter();
  if (!highlighter.isLanguageSupported(file.path) || hasOversizedDiffLine(file)) {
    return file;
  }

  let newTokensByLine: Map<number, HighlightToken[]> | null = null;
  const oldTokensByLine =
    typeof options.oldFileContent === "string"
      ? buildFullFileTokenLookup(highlighter, options.oldFileContent, file.path)
      : null;
  if (typeof options.newFileContent === "string") {
    newTokensByLine = buildFullFileTokenLookup(highlighter, options.newFileContent, file.path);
  } else {
    try {
      const fileContent = await readFile(resolve(cwd, file.path), "utf-8");
      newTokensByLine = buildFullFileTokenLookup(highlighter, fileContent, file.path);
    } catch {
      // Deleted or unavailable files use reconstructed tokens below.
    }
  }

  // Reconstruct from the hunks only the side whose full file is missing or unusable.
  return applyTokensToHunks(
    file,
    newTokensByLine ??
      buildReconstructedTokenLookup(highlighter, reconstructNewFile(file.hunks), file.path),
    oldTokensByLine ??
      buildReconstructedTokenLookup(highlighter, reconstructOldFile(file.hunks), file.path),
  );
}

function applyTokensToHunks(
  file: ParsedDiffFile,
  newTokensByLine: Map<number, HighlightToken[]>,
  oldTokensByLine: Map<number, HighlightToken[]>,
): ParsedDiffFile {
  const highlightedHunks = file.hunks.map((hunk) => {
    let oldLineNum = hunk.oldStart;
    let newLineNum = hunk.newStart;

    const highlightedLines = hunk.lines.map((line): DiffLine => {
      if (line.type === "header") {
        return line;
      }

      let tokens: HighlightToken[] | undefined;

      if (line.type === "add") {
        tokens = newTokensByLine.get(newLineNum);
        newLineNum++;
      } else if (line.type === "remove") {
        tokens = oldTokensByLine.get(oldLineNum);
        oldLineNum++;
      } else if (line.type === "context") {
        // Context lines exist in both - use new file version
        tokens = newTokensByLine.get(newLineNum);
        oldLineNum++;
        newLineNum++;
      }

      return tokens ? { ...line, tokens } : line;
    });

    return { ...hunk, lines: highlightedLines };
  });

  return { ...file, hunks: highlightedHunks };
}

/**
 * Parse and highlight a complete diff, using actual file content when available.
 */
export async function parseAndHighlightDiff(
  diffText: string,
  cwd: string,
  options: ParseAndHighlightDiffOptions = {},
): Promise<ParsedDiffFile[]> {
  const files = parseDiff(diffText);

  const highlightedFiles = await Promise.all(
    files.map(async (file) => {
      const [oldFileContent, newFileContent] = await Promise.all([
        options.getOldFileContent?.(file),
        options.getNewFileContent?.(file),
      ]);

      return highlightDiffWithFileContent(file, cwd, {
        oldFileContent: oldFileContent ?? undefined,
        newFileContent: newFileContent ?? undefined,
      });
    }),
  );

  return highlightedFiles;
}

// Re-export types
export type { HighlightToken };
