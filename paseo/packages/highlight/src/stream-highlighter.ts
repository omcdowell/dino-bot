import type { StreamParser } from "@codemirror/language";
import { tags, type Tag } from "@lezer/highlight";
import { staticSyntaxHighlighter } from "./syntax-roles.js";
import type { HighlightStyle } from "./types.js";

/**
 * Runs a CodeMirror legacy mode (Swift, Dart) for static highlighting without the editor. The
 * phone highlights code but has no editor, and `StreamLanguage` would bring @codemirror/view and
 * state into its bundle (R6). The stream and the token-name table follow @codemirror/language's
 * `StringStream` and `StreamLanguage` (MIT), which these modes are written against; the web editor
 * still uses `StreamLanguage` itself (codemirror.ts). highlighter.test.ts pins the result.
 */
class LineStream {
  pos = 0;
  start = 0;

  constructor(
    readonly string: string,
    readonly indentUnit: number,
  ) {}

  eol(): boolean {
    return this.pos >= this.string.length;
  }
  sol(): boolean {
    return this.pos === 0;
  }
  peek(): string | undefined {
    return this.string.charAt(this.pos) || undefined;
  }
  next(): string | undefined {
    if (this.pos < this.string.length) return this.string.charAt(this.pos++);
    return undefined;
  }
  eat(match: string | RegExp | ((ch: string) => boolean)): string | undefined {
    const ch = this.string.charAt(this.pos);
    const ok =
      typeof match === "string"
        ? ch === match
        : ch !== "" && (match instanceof RegExp ? match.test(ch) : match(ch));
    if (!ok) return undefined;
    this.pos += 1;
    return ch;
  }
  eatWhile(match: string | RegExp | ((ch: string) => boolean)): boolean {
    const start = this.pos;
    while (this.eat(match)) {
      // consume
    }
    return this.pos > start;
  }
  eatSpace(): boolean {
    const start = this.pos;
    while (/[\s\u00a0]/.test(this.string.charAt(this.pos))) this.pos += 1;
    return this.pos > start;
  }
  skipToEnd(): void {
    this.pos = this.string.length;
  }
  skipTo(ch: string): boolean | undefined {
    const found = this.string.indexOf(ch, this.pos);
    if (found === -1) return undefined;
    this.pos = found;
    return true;
  }
  backUp(n: number): void {
    this.pos -= n;
  }
  column(): number {
    return countColumn(this.string, this.start);
  }
  indentation(): number {
    const end = this.string.search(/[^\s\u00a0]/);
    return countColumn(this.string, end === -1 ? this.string.length : end);
  }
  match(
    pattern: string | RegExp,
    consume?: boolean,
    caseInsensitive?: boolean,
  ): boolean | RegExpMatchArray | null {
    if (typeof pattern === "string") {
      const cased = (text: string) => (caseInsensitive ? text.toLowerCase() : text);
      const substr = this.string.substr(this.pos, pattern.length);
      if (cased(substr) !== cased(pattern)) return null;
      if (consume !== false) this.pos += pattern.length;
      return true;
    }
    const found = this.string.slice(this.pos).match(pattern);
    if (found && (found.index ?? 0) > 0) return null;
    if (found && consume !== false) this.pos += found[0].length;
    return found;
  }
  current(): string {
    return this.string.slice(this.start, this.pos);
  }
}

const TAB_SIZE = 4;
const INDENT_UNIT = 2;

function countColumn(text: string, end: number): number {
  let column = 0;
  for (let index = 0; index < end; index += 1) {
    column = text.charCodeAt(index) === 9 ? column + TAB_SIZE - (column % TAB_SIZE) : column + 1;
  }
  return column;
}

// StreamLanguage's names for the legacy token names (its defaultTable).
const LEGACY_NAMES: Record<string, string> = {
  variable: "variableName",
  "variable-2": "variableName.special",
  "string-2": "string.special",
  def: "variableName.definition",
  tag: "tagName",
  attribute: "attributeName",
  type: "typeName",
  builtin: "variableName.standard",
  qualifier: "modifier",
  error: "invalid",
  header: "heading",
  property: "propertyName",
};

const styleCache = new Map<string, HighlightStyle | null>();

function styleForToken(token: string): HighlightStyle | null {
  const cached = styleCache.get(token);
  if (cached !== undefined) return cached;
  const resolved: Tag[] = [];
  for (const name of (LEGACY_NAMES[token] ?? token).split(" ")) {
    let found: Tag[] = [];
    for (const part of name.split(".")) {
      const value = (tags as unknown as Record<string, Tag | ((tag: Tag) => Tag) | undefined>)[
        part
      ];
      if (typeof value === "function") found = found.map(value);
      else if (value && found.length === 0) found = [value];
    }
    resolved.push(...found);
  }
  // highlightTree hands the highlighter's class string over as the style; so does this.
  const style = (
    resolved.length > 0 ? (staticSyntaxHighlighter.style(resolved) ?? null) : null
  ) as HighlightStyle | null;
  styleCache.set(token, style);
  return style;
}

/** One style per character of `code`, as highlightTree fills it for a Lezer parser. */
export function streamStyleMap(
  mode: StreamParser<unknown>,
  code: string,
): Array<HighlightStyle | null> {
  const styles: Array<HighlightStyle | null> = Array.from({ length: code.length }, () => null);
  const state = mode.startState ? mode.startState(INDENT_UNIT) : true;
  let lineStart = 0;
  for (const line of code.split("\n")) {
    const stream = new LineStream(line, INDENT_UNIT);
    if (stream.eol()) {
      mode.blankLine?.(state, INDENT_UNIT);
    }
    while (!stream.eol()) {
      const token = readToken(mode, stream, state);
      const style = token ? styleForToken(token) : null;
      if (style) styles.fill(style, lineStart + stream.start, lineStart + stream.pos);
      if (stream.start > 10_000) break;
    }
    lineStart += line.length + 1;
  }
  return styles;
}

function readToken(mode: StreamParser<unknown>, stream: LineStream, state: unknown): string | null {
  stream.start = stream.pos;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const token = mode.token(stream as never, state);
    if (stream.pos > stream.start) return token;
  }
  throw new Error("Stream parser failed to advance stream.");
}
