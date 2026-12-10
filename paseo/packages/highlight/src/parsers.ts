import type { StreamParser } from "@codemirror/language";
import { dart } from "@codemirror/legacy-modes/mode/clike";
import { swift } from "@codemirror/legacy-modes/mode/swift";
import { parser as jsParser } from "@lezer/javascript";
import { parser as jsonParser } from "@lezer/json";
import { parser as cssParser } from "@lezer/css";
import { parser as cppParser } from "@lezer/cpp";
import { parser as goParser } from "@lezer/go";
import { parser as htmlParser } from "@lezer/html";
import { parser as javaParser } from "@lezer/java";
import { parser as pythonParser } from "@lezer/python";
import { parser as markdownParser } from "@lezer/markdown";
import { parser as phpParser } from "@lezer/php";
import { parser as rustParser } from "@lezer/rust";
import { parser as xmlParser } from "@lezer/xml";
import { parser as yamlParser } from "@lezer/yaml";
import { parser as elixirParser } from "lezer-elixir";
import type { Parser } from "@lezer/common";
import { parser as csharpParser } from "./csharp/parser.js";
import { parser as nixParser } from "./nix/parser.js";
import { astroParser } from "./astro/parser.js";
import { vueParser } from "./vue/parser.js";
import { parser as svelteBaseParser } from "./svelte/parser.js";
import { configureNesting, defaultNesting } from "./svelte/nesting.js";

/**
 * The grammar for each file extension, as plain Lezer parsers and legacy stream modes. This module
 * and the static highlighter never import @codemirror/view or state: the phone bundles them and has
 * no editor (R6). The editor's Language objects live in codemirror.ts.
 */
export type Grammar =
  | { kind: "lezer"; parser: Parser }
  | { kind: "stream"; mode: StreamParser<unknown> };

const js = jsParser;
const cpp = cppParser;

function lezer(parser: Parser): Grammar {
  return { kind: "lezer", parser };
}

function stream(mode: StreamParser<unknown>): Grammar {
  return { kind: "stream", mode };
}

const grammarsByExtension: Record<string, Grammar> = {
  // JavaScript/TypeScript
  js: lezer(js),
  jsx: lezer(js.configure({ dialect: "jsx" })),
  ts: lezer(js.configure({ dialect: "ts" })),
  tsx: lezer(js.configure({ dialect: "ts jsx" })),
  mjs: lezer(js),
  cjs: lezer(js),
  // C / C++ / Objective-C
  c: lezer(cpp),
  h: lezer(cpp),
  cc: lezer(cpp),
  cpp: lezer(cpp),
  cxx: lezer(cpp),
  hpp: lezer(cpp),
  hxx: lezer(cpp),
  m: lezer(cpp),
  mm: lezer(cpp),
  // JSON
  json: lezer(jsonParser),
  // CSS
  css: lezer(cssParser),
  scss: lezer(cssParser),
  // HTML
  html: lezer(htmlParser),
  htm: lezer(htmlParser),
  // Svelte
  svelte: lezer(svelteBaseParser.configure({ wrap: configureNesting(defaultNesting) })),
  // Astro
  astro: lezer(astroParser),
  // Vue
  vue: lezer(vueParser),
  // XML
  xml: lezer(xmlParser),
  // Java
  java: lezer(javaParser),
  // Python
  py: lezer(pythonParser),
  // Go
  go: lezer(goParser),
  // PHP
  php: lezer(phpParser),
  // YAML
  yaml: lezer(yamlParser),
  yml: lezer(yamlParser),
  // Rust
  rs: lezer(rustParser),
  // Swift
  swift: stream(swift),
  // Dart
  dart: stream(dart),
  // C#
  cs: lezer(csharpParser),
  // Nix
  nix: lezer(nixParser),
  // Elixir
  ex: lezer(elixirParser),
  exs: lezer(elixirParser),
  // Markdown
  md: lezer(markdownParser),
  mdx: lezer(markdownParser),
};

function extensionOf(filename: string): string | null {
  const ext = filename.split(".").pop()?.toLowerCase();
  return ext ? ext : null;
}

export function getGrammarForFile(filename: string): Grammar | null {
  const ext = extensionOf(filename);
  if (!ext) return null;
  return Object.prototype.hasOwnProperty.call(grammarsByExtension, ext)
    ? grammarsByExtension[ext]
    : null;
}

export function isLanguageSupported(filename: string): boolean {
  return getGrammarForFile(filename) !== null;
}

export function getSupportedExtensions(): string[] {
  return Object.keys(grammarsByExtension);
}
