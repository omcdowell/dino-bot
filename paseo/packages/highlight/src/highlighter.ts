import { TreeFragment, type Parser, type Tree } from "@lezer/common";
import { highlightTree } from "@lezer/highlight";
import type { StreamParser } from "@codemirror/language";
import type { HighlightStyle, HighlightToken } from "./types.js";
import { getGrammarForFile, type Grammar } from "./parsers.js";
import { copyStreamState, streamLineStyles, streamStartState } from "./stream-highlighter.js";
import { staticSyntaxHighlighter } from "./syntax-roles.js";

type Styles = ArrayLike<HighlightStyle | null>;

/**
 * A highlighted text that can be extended. `highlightCodeIncremental` resumes from it when the new
 * text starts with `code` (a code fence that is still streaming): the tokens are the same as a
 * full `highlightCode` of the new text, without redoing the whole text per chunk.
 */
export interface CodeHighlight {
  readonly code: string;
  readonly lines: HighlightToken[][];
}

// Resume state, kept off the public object.
type ResumeState =
  | {
      kind: "lezer";
      grammar: Grammar;
      parser: Parser;
      tree: Tree;
      fragments: readonly TreeFragment[];
      /** Start of the first error node in `tree`, or the text length when there is none. */
      firstError: number;
      styles: Array<HighlightStyle | null>;
    }
  | {
      kind: "stream";
      grammar: Grammar;
      mode: StreamParser<unknown>;
      /** Mode state at the start of the last line, never mutated (copy before use). */
      lastLineState: unknown;
    };

const resumeStates = new WeakMap<CodeHighlight, ResumeState>();

export function highlightCode(code: string, filename: string): HighlightToken[][] {
  const grammar = getGrammarForFile(filename);
  if (!grammar) return plainLines(code);
  if (grammar.kind === "stream") return streamHighlight(grammar, grammar.mode, code, null).lines;
  return linesFromStyles(code.split("\n"), lezerStyleMap(grammar.parser.parse(code), code.length));
}

export function highlightLine(line: string, filename: string): HighlightToken[] {
  const result = highlightCode(line, filename);
  return result[0] ?? [{ text: line, style: null }];
}

/**
 * Highlight `code`, resuming from `previous` when `code` extends `previous.code` in the same
 * language. Lines whose tokens did not change keep their arrays from `previous`.
 */
export function highlightCodeIncremental(
  code: string,
  filename: string,
  previous?: CodeHighlight | null,
): CodeHighlight {
  const grammar = getGrammarForFile(filename);
  if (!grammar) return { code, lines: plainLines(code) };
  const resume = previous ? resumeStates.get(previous) : undefined;
  const from =
    previous && resume?.grammar === grammar && code.startsWith(previous.code) ? previous : null;
  if (from && from.code.length === code.length) return from;
  if (grammar.kind === "stream") {
    return streamHighlight(grammar, grammar.mode, code, from && { prev: from, resume });
  }
  return lezerHighlight(grammar, grammar.parser, code, from && { prev: from, resume });
}

interface Resume {
  prev: CodeHighlight;
  resume: ResumeState | undefined;
}

function lezerHighlight(
  grammar: Grammar,
  parser: Parser,
  code: string,
  from: Resume | null,
): CodeHighlight {
  const state = from?.resume?.kind === "lezer" ? from.resume : null;
  let fragments: readonly TreeFragment[] = [];
  if (from && state) {
    // Lezer recovers from a syntax error depending on the text after it, so a node from an
    // error-recovered region can differ from a full parse of the longer text. Reuse only the tree
    // before the first error: from there on the text is parsed again, as a full parse would.
    const end = from.prev.code.length;
    const cut = Math.min(state.firstError, end);
    fragments = TreeFragment.applyChanges(state.fragments, [
      { fromA: cut, toA: end, fromB: cut, toB: code.length },
    ]);
  }
  const tree = parser.parse(code, fragments);
  const styles = lezerStyleMap(tree, code.length);
  const lineTexts = code.split("\n");
  const lines: HighlightToken[][] = [];
  let lineStart = 0;
  // Every line but the last of the previous text is unchanged text: keep its tokens when its
  // styles are unchanged too.
  const keepable = from && state ? from.prev.lines.length - 1 : 0;
  for (let index = 0; index < lineTexts.length; index++) {
    const line = lineTexts[index];
    if (
      index < keepable &&
      state &&
      from &&
      sameStyles(state.styles, styles, lineStart, lineStart + line.length)
    ) {
      lines.push(from.prev.lines[index]);
    } else {
      lines.push(lineTokens(line, styles, lineStart));
    }
    lineStart += line.length + 1;
  }
  const result: CodeHighlight = { code, lines };
  resumeStates.set(result, {
    kind: "lezer",
    grammar,
    parser,
    tree,
    fragments: TreeFragment.addTree(tree, fragments),
    firstError: firstErrorPosition(tree),
    styles,
  });
  return result;
}

function streamHighlight(
  grammar: Grammar,
  mode: StreamParser<unknown>,
  code: string,
  from: Resume | null,
): CodeHighlight {
  const lineTexts = code.split("\n");
  const state0 = from?.resume?.kind === "stream" ? from.resume : null;
  const lines: HighlightToken[][] = [];
  let first = 0;
  let state: unknown;
  if (from && state0) {
    // Lines before the previous last line are complete: a stream mode never revisits a line.
    first = from.prev.lines.length - 1;
    for (let index = 0; index < first; index++) lines.push(from.prev.lines[index]);
    state = copyStreamState(mode, state0.lastLineState);
  } else {
    state = streamStartState(mode);
  }
  let lastLineState: unknown = state;
  for (let index = first; index < lineTexts.length; index++) {
    const line = lineTexts[index];
    if (index === lineTexts.length - 1) lastLineState = copyStreamState(mode, state);
    lines.push(lineTokens(line, streamLineStyles(mode, line, state), 0));
  }
  const result: CodeHighlight = { code, lines };
  resumeStates.set(result, { kind: "stream", grammar, mode, lastLineState });
  return result;
}

function plainLines(code: string): HighlightToken[][] {
  return code.split("\n").map((line) => [{ text: line, style: null }]);
}

function linesFromStyles(lineTexts: string[], styles: Styles): HighlightToken[][] {
  const lines: HighlightToken[][] = [];
  let lineStart = 0;
  for (const line of lineTexts) {
    lines.push(lineTokens(line, styles, lineStart));
    lineStart += line.length + 1;
  }
  return lines;
}

/** Tokens of one line: runs of equal style. `styles[offset + i]` is the style of `line[i]`. */
function lineTokens(line: string, styles: Styles, offset: number): HighlightToken[] {
  if (line.length === 0) return [{ text: "", style: null }];
  const tokens: HighlightToken[] = [];
  let start = 0;
  let style = styles[offset];
  for (let i = 1; i < line.length; i++) {
    const next = styles[offset + i];
    if (next !== style) {
      tokens.push({ text: line.slice(start, i), style });
      start = i;
      style = next;
    }
  }
  tokens.push({ text: line.slice(start), style });
  return tokens;
}

function sameStyles(a: Styles, b: Styles, from: number, to: number): boolean {
  for (let i = from; i < to; i++) if (a[i] !== b[i]) return false;
  return true;
}

// One style per character of the parsed text.
function lezerStyleMap(tree: Tree, length: number): Array<HighlightStyle | null> {
  const styleMap = Array<HighlightStyle | null>(length).fill(null);
  highlightTree(tree, staticSyntaxHighlighter, (from, to, classes) => {
    for (let i = from; i < to && i < length; i++) {
      styleMap[i] = classes as HighlightStyle;
    }
  });
  return styleMap;
}

function firstErrorPosition(tree: Tree): number {
  const cursor = tree.cursor();
  do {
    if (cursor.type.isError) return cursor.from;
  } while (cursor.next());
  return tree.length;
}
