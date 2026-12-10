import {
  defineLanguageFacet,
  HighlightStyle as CodeMirrorHighlightStyle,
  Language,
  StreamLanguage,
} from "@codemirror/language";
import { csharpLanguage } from "./csharp/language.js";
import { nixLanguage } from "./nix/language.js";
import { getGrammarForFile, type Grammar } from "./parsers.js";
import { syntaxRoleTags } from "./syntax-roles.js";
import type { HighlightStyle } from "./types.js";

/**
 * The CodeMirror editor side (`@getpaseo/highlight/codemirror`): web and desktop only. It is a
 * separate entry so the phone, which only highlights, never bundles @codemirror/view and state (R6).
 */
const languages = new WeakMap<Grammar, Language>();

function languageFor(grammar: Grammar, ext: string): Language {
  const cached = languages.get(grammar);
  if (cached) return cached;
  let language: Language;
  if (ext === "cs") language = csharpLanguage;
  else if (ext === "nix") language = nixLanguage;
  else if (grammar.kind === "stream") language = StreamLanguage.define(grammar.mode);
  else language = new Language(defineLanguageFacet(), grammar.parser);
  languages.set(grammar, language);
  return language;
}

export function getLanguageForFile(filename: string): Language | null {
  const grammar = getGrammarForFile(filename);
  if (!grammar) return null;
  return languageFor(grammar, filename.split(".").pop()?.toLowerCase() ?? "");
}

export function createCodeMirrorHighlightStyle(colors: Record<HighlightStyle, string>) {
  return CodeMirrorHighlightStyle.define(
    syntaxRoleTags.map(({ tag, role }) => ({ tag, color: colors[role] })),
  );
}
