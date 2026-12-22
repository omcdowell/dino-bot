export type { HighlightStyle, HighlightToken } from "./types.js";
// No CodeMirror editor code here (R6): the phone imports this entry. The editor side is
// `@getpaseo/highlight/codemirror`.
export { isLanguageSupported, getSupportedExtensions } from "./parsers.js";
export type { CodeHighlight } from "./highlighter.js";
export { highlightCode, highlightCodeIncremental, highlightLine } from "./highlighter.js";
export { darkHighlightColors, lightHighlightColors } from "./colors.js";
export type { SyntaxThemeId, SyntaxThemeOption, SyntaxColors } from "./themes.js";
export {
  SYNTAX_THEME_IDS,
  SYNTAX_THEME_OPTIONS,
  isSyntaxThemeId,
  resolveSyntaxColors,
} from "./themes.js";
