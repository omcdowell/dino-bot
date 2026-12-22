import MarkdownIt from "markdown-it";

// Only block maps are needed here; inline parsing belongs to each rendered block.
const markdownBlockParser = new MarkdownIt();
markdownBlockParser.core.ruler.disable("inline");

/** A chunk of nothing but link reference definitions, and the labels it defines. */
export interface MarkdownDefinitionChunk {
  text: string;
  start: number;
  /** Normalized the way the renderer matches labels (`normalizeReference`). */
  labels: string[];
}

/** One rendered block: the definition chunks that lead it, then its content. */
export interface MarkdownBlockPart {
  /** The block as `splitMarkdownBlocks` returns it. */
  text: string;
  /** Where the block starts in the split text. */
  start: number;
  definitions: MarkdownDefinitionChunk[];
  /** The content after the definitions; null for a block made only of definitions. */
  body: string | null;
  /** Normalized labels of every `[...]` in the body: the references it may hold. */
  references: string[];
}

// The renderer decides what counts as a definition, so ask the same parser: a block
// that produces no tokens but registers references is nothing but definitions.
function linkReferenceDefinitionLabels(block: string): string[] | null {
  // A definition's label is closed by `]` with the `:` right after it (CommonMark; markdown-it's
  // reference rule checks the same), so a block without `]:` has none: skip the parse.
  if (!block.includes("]:")) return null;
  const env: { references?: Record<string, unknown> } = {};
  const tokens = markdownBlockParser.parse(block, env);
  const labels = Object.keys(env.references ?? {});
  return tokens.length === 0 && labels.length > 0 ? labels : null;
}

interface RawBlock {
  text: string;
  start: number;
}

const BRACKETED = /\[((?:[^[\]\\]|\\.)+)\]/g;

/** Labels a block may reference: every bracketed span, normalized like a definition label. */
function referencedLabels(body: string): string[] {
  if (!body.includes("[")) return [];
  const labels = new Set<string>();
  for (const match of body.matchAll(BRACKETED)) {
    labels.add(markdownBlockParser.utils.normalizeReference(match[1]!));
  }
  return [...labels];
}

/**
 * Definitions render nothing, so a block made only of them would paint an empty row. Fold
 * it into the block below, or leave it as its own block when nothing follows. Never into
 * the block above: while a message streams, the blocks above are already settled, so a
 * definition there would make the streamed split differ from the split of the whole text.
 * Joining a definition to the block that uses it is the caller's job (see presentation).
 */
function foldLinkReferenceDefinitions(blocks: RawBlock[]): MarkdownBlockPart[] {
  const parts: MarkdownBlockPart[] = [];
  let leading: MarkdownDefinitionChunk[] = [];
  for (const { text: block, start } of blocks) {
    const labels = linkReferenceDefinitionLabels(block);
    if (labels) {
      leading.push({ text: block, start, labels });
      continue;
    }
    parts.push({
      text: [...leading.map((chunk) => chunk.text), block].join("\n\n"),
      start: leading[0]?.start ?? start,
      definitions: leading,
      body: block,
      references: referencedLabels(block),
    });
    leading = [];
  }
  if (leading.length > 0) {
    parts.push({
      text: leading.map((chunk) => chunk.text).join("\n\n"),
      start: leading[0]!.start,
      definitions: leading,
      body: null,
      references: [],
    });
  }
  return parts;
}

export function splitMarkdownBlockParts(text: string): MarkdownBlockPart[] {
  if (text.length === 0) {
    return [];
  }

  const blocks: RawBlock[] = [];
  let currentLines: string[] = [];
  let currentStart = 0;
  let sawBlockSeparator = false;
  const lines = text.split("\n");
  const structuralBlankLines = getStructuralBlankLines(text, lines);

  let lineStart = 0;
  for (const [index, line] of lines.entries()) {
    const start = lineStart;
    lineStart += line.length + 1;
    const isBlankLine = line.trim().length === 0;

    if (isBlankLine && structuralBlankLines.has(index)) {
      currentLines.push(line);
      continue;
    }

    if (isBlankLine) {
      if (currentLines.length > 0) {
        sawBlockSeparator = true;
      }
      continue;
    }

    if (sawBlockSeparator) {
      blocks.push({ text: currentLines.join("\n"), start: currentStart });
      currentLines = [];
      sawBlockSeparator = false;
    }

    if (currentLines.length === 0) currentStart = start;
    currentLines.push(line);
  }

  if (currentLines.length > 0) {
    blocks.push({ text: currentLines.join("\n"), start: currentStart });
  }

  return foldLinkReferenceDefinitions(blocks.filter((block) => block.text.length > 0));
}

export function splitMarkdownBlocks(text: string): string[] {
  return splitMarkdownBlockParts(text).map((part) => part.text);
}

interface ChunkRef {
  part: number;
  chunk: number;
}

/** Whether a part takes part in reference placement: it defines or may reference a label. */
export function hasLinkReferenceRole(part: MarkdownBlockPart): boolean {
  return part.definitions.length > 0 || part.references.length > 0;
}

/**
 * The text to render for parts when every block renders on its own. A block that
 * references a label defined in another block gets that definition chunk put in front of
 * it (a leading definition folds into the block below, so it resolves there). A chunk
 * that some block uses leaves its own block unless that block uses it too, so a
 * definition is shown in one place unless several blocks use it. The first definition of
 * a label wins, as in a whole-document parse; chunks keep document order inside a block.
 *
 * `candidates` are the indexes of the parts with `hasLinkReferenceRole`, ascending; no
 * other part is read. Returns the text of each part whose rendered text is not its `text`.
 */
export function placeLinkReferenceDefinitions(
  parts: readonly MarkdownBlockPart[],
  candidates: readonly number[],
): Map<number, string> {
  const placedTexts = new Map<number, string>();
  const winners = new Map<string, ChunkRef>();
  for (const part of candidates) {
    for (const [chunk, { labels }] of parts[part]!.definitions.entries()) {
      for (const label of labels) if (!winners.has(label)) winners.set(label, { part, chunk });
    }
  }
  if (winners.size === 0) return placedTexts;

  const used = new Set<string>();
  const needs = new Map<number, ChunkRef[]>();
  for (const part of candidates) {
    for (const label of parts[part]!.references) {
      const winner = winners.get(label);
      if (!winner) continue;
      used.add(`${winner.part}:${winner.chunk}`);
      const needed = needs.get(part) ?? [];
      if (!needed.includes(winner)) needed.push(winner);
      needs.set(part, needed);
    }
  }
  if (used.size === 0) return placedTexts;

  for (const index of candidates) {
    const part = parts[index]!;
    const placed = [...(needs.get(index) ?? [])];
    for (const chunk of part.definitions.keys()) {
      const own = placed.some((ref) => ref.part === index && ref.chunk === chunk);
      if (!own && !used.has(`${index}:${chunk}`)) placed.push({ part: index, chunk });
    }
    const unchanged =
      placed.length === part.definitions.length && placed.every((ref) => ref.part === index);
    if (unchanged) continue;
    placed.sort((a, b) => a.part - b.part || a.chunk - b.chunk);
    const chunks = placed.map((ref) => parts[ref.part]!.definitions[ref.chunk]!.text);
    placedTexts.set(index, [...chunks, ...(part.body === null ? [] : [part.body])].join("\n\n"));
  }
  return placedTexts;
}

function getStructuralBlankLines(text: string, lines: string[]): Set<number> {
  const blankLines = new Set<number>();
  for (const token of markdownBlockParser.parse(text, {})) {
    if (token.level !== 0 || !token.map) {
      continue;
    }
    const [start, end] = token.map;
    for (let index = start; index < end - 1; index += 1) {
      if (lines[index]?.trim().length === 0) {
        blankLines.add(index);
      }
    }
  }
  return blankLines;
}
