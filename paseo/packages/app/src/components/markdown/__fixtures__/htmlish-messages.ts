// 50 synthetic messages shaped like real agent replies and user prompts (no real content), for the
// html-ish parity golden (html-ish.parity.test.ts). Most have no `<`, as most replies do; the rest
// mix in the HTML the splitter handles and text that only looks like HTML.

const fence = (lang: string, body: string) => `\`\`\`${lang}\n${body}\n\`\`\``;

const plain: string[] = [
  "Done. The build passes.",
  "I'll look at `src/server/session.ts` first.",
  "## Summary\n\nThe failing test reads a stale cache entry.\n\n- Cleared the entry on write\n- Added a regression test",
  "Here is the fix:\n\n" +
    fence("ts", "export function add(a: number, b: number) {\n  return a + b;\n}"),
  "1. Install the deps\n2. Run `npm test`\n3. Commit\n\n> Note: run it from the repo root.",
  "| Metric | Before | After |\n| --- | --- | --- |\n| p50 | 12 ms | 3 ms |\n| p99 | 80 ms | 9 ms |",
  "See [the docs](https://example.com/docs) and [the guide][guide].\n\n[guide]: https://example.com/guide",
  "Tom & Jerry &amp; friends &lt;not a tag&gt; &#169; 2026",
  "Windows line endings\r\nsecond line\r\n\r\nthird paragraph",
  "Trailing spaces  \nhard break above.\n\n\n\nMany blank lines above.",
  "**bold** *italic* ~~struck~~ `code` and a footnote-ish [^1]",
  "Arrow -> and fat arrow => and a > quote marker mid-line.",
  "- [ ] todo one\n- [x] todo two\n  - nested item\n    - deeper",
  fence("diff", "-const a = 1;\n+const a = 2;"),
  "````md\n" + fence("js", "console.log(1)") + "\n````",
  "Inline ``code with ` backtick`` and `a > b` comparison.",
  "Emoji 🚀 and accents é à ü and CJK 中文.",
  "",
  "   ",
  "\n\nLeading blank lines",
  "A very long line " + "word ".repeat(400),
  "Path: /work/repo/src/index.ts:42:7",
  "JSON:\n\n" + fence("json", '{\n  "a": 1,\n  "b": [true, null]\n}'),
  "* star list\n+ plus list\n- dash list",
  "Setext heading\n===\n\nAnother\n---",
  "    indented code block\n    second line",
  "Text with a backslash \\* not emphasis \\_ either.",
  "~~~\ntilde fence\n~~~",
  "Unclosed fence\n\n```py\nprint('streaming')",
  "Mixed: `inline` then\n\n" + fence("sh", "echo done && exit 0") + "\n\nAfter the fence.",
];

const withHtml: string[] = [
  "<details>\n<summary>More</summary>\n\nHidden body with `code`.\n\n</details>",
  '<img alt="Shot" src="https://example.com/shot.png" width="320" height="200">\n\nCaption below',
  '<a href="https://example.com"><img alt="Badge" src="https://example.com/badge.svg"></a> Build status',
  "Before<br>after a break",
  "<!-- hidden comment -->\nVisible text",
  "Compare a < b and b > c in prose.",
  "Generic `Array<string>` in inline code and " +
    fence("ts", "const m = new Map<string, number>();"),
  "<b>bold</b> <i>italic</i> <del>gone</del> <strong>strong</strong>",
  "<sub>small print</sub> and <kbd>Ctrl</kbd>+<kbd>C</kbd>",
  "<details><summary>Outer</summary>\n<details><summary>Inner</summary>Deep</details>\n</details>",
  "Unclosed <div> tag in a sentence",
  '<p align="center">\n  <img alt="Logo" src="https://example.com/logo.png">\n</p>',
  "Email <someone@example.com> and URL <https://example.com>",
  "<script>alert(1)</script> should stay text",
  "1 <= 2 and 3 >= 2, x<y",
  '<picture><source srcset="https://example.com/a.webp"><img alt="Pic" src="https://example.com/a.png"></picture>',
  "Line one\n<hr>\nLine two",
  "Text <em>emph</em> with `<code>` inside backticks",
  "<details>\n<summary>No body</summary>\n</details>\n\nAfter details",
  '<img alt="Unsafe" src="javascript:alert(1)">',
];

export const HTMLISH_PARITY_MESSAGES: readonly string[] = [...plain, ...withHtml];
