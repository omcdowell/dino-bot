import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import {
  highlightCode,
  highlightCodeIncremental,
  highlightLine,
  type CodeHighlight,
} from "../highlighter.js";

describe("highlightCode", () => {
  it("highlights JavaScript code with correct token styles", () => {
    const code = "const x = 42;";
    const result = highlightCode(code, "test.js");

    expect(result).toHaveLength(1);
    const tokens = result[0];
    expect(tokens.length).toBeGreaterThan(1);

    const keywordToken = tokens.find((t) => t.text === "const");
    expect(keywordToken?.style).toBe("keyword");

    const numberToken = tokens.find((t) => t.text === "42");
    expect(numberToken?.style).toBe("number");
  });

  it("highlights Python code", () => {
    const code = 'def hello():\n    print("world")';
    const result = highlightCode(code, "test.py");

    expect(result).toHaveLength(2);

    const defToken = result[0].find((t) => t.text === "def");
    expect(defToken?.style).toBe("keyword");

    const stringToken = result[1].find((t) => t.text.includes("world"));
    expect(stringToken?.style).toBe("string");
  });

  it("highlights Swift code", () => {
    const code = 'struct Greeter {\n    let message = "hello"\n}';
    const result = highlightCode(code, "test.swift");

    expect(result).toHaveLength(3);

    const structToken = result[0].find((t) => t.text === "struct");
    expect(structToken?.style).toBe("keyword");

    const typeToken = result[0].find((t) => t.text === "Greeter");
    expect(typeToken?.style).toBe("definition");

    const stringToken = result[1].find((t) => t.text.includes("hello"));
    expect(stringToken?.style).toBe("string");
  });

  it("highlights Dart code", () => {
    const code = 'class Greeter {\n  final String message = "hello";\n}';
    const result = highlightCode(code, "test.dart");

    expect(result).toHaveLength(3);

    const classToken = result[0].find((t) => t.text === "class");
    expect(classToken?.style).toBe("keyword");

    const finalToken = result[1].find((t) => t.text === "final");
    expect(finalToken?.style).toBe("keyword");

    const stringToken = result[1].find((t) => t.text.includes("hello"));
    expect(stringToken?.style).toBe("string");
  });

  it("highlights C# code", () => {
    const code = 'class Greeter {\n    string message = "hello";\n}';
    const result = highlightCode(code, "test.cs");

    expect(result).toHaveLength(3);

    const classToken = result[0].find((t) => t.text === "class");
    expect(classToken?.style).toBe("keyword");

    const stringToken = result[1].find((t) => t.text.includes("hello"));
    expect(stringToken?.style).toBe("string");
  });

  it("highlights Nix code", () => {
    const code = 'let message = "hello"; in message';
    const result = highlightCode(code, "default.nix");

    const letToken = result[0].find((token) => token.text === "let");
    expect(letToken?.style).toBe("keyword");

    const stringToken = result[0].find((token) => token.text.includes("hello"));
    expect(stringToken?.style).toBe("string");
  });

  it("highlights Svelte components across script, markup, and style", () => {
    const code = [
      '<script lang="ts">',
      "  let count: number = 1;",
      "</script>",
      "",
      "{#if count > 0}",
      '  <span class="badge">{count}</span>',
      "{/if}",
      "",
      "<style>",
      "  .badge {",
      "    color: red;",
      "  }",
      "</style>",
    ].join("\n");
    const result = highlightCode(code, "Counter.svelte");

    expect(result[1].find((t) => t.text === "let")?.style).toBe("keyword");
    expect(result[1].find((t) => t.text === "number")?.style).toBe("type");

    expect(result[4].find((t) => t.text === "if")?.style).toBe("keyword");
    expect(result[4].find((t) => t.text === "count")?.style).toBe("variable");

    expect(result[5].find((t) => t.text === "span")?.style).toBe("tag");
    expect(result[5].find((t) => t.text === "class")?.style).toBe("attribute");
    expect(result[5].find((t) => t.text === "count")?.style).toBe("variable");

    expect(result[9].find((t) => t.text === "badge")?.style).toBe("class");
    expect(result[10].find((t) => t.text === "color")?.style).toBe("property");
  });

  it("highlights Astro components across frontmatter, markup, and style", () => {
    const code = `---
const title = "Hello";
---
<main class="page">
  <h1>{title}</h1>
</main>
<style>
  .page { color: red; }
</style>`;

    const tokens = highlightCode(code, "Page.astro").flat();

    expect(tokens).toEqual(
      expect.arrayContaining([
        { text: "const", style: "keyword" },
        { text: '"Hello"', style: "string" },
        { text: "main", style: "tag" },
        { text: "class", style: "attribute" },
        { text: "title", style: "variable" },
        { text: "page", style: "class" },
        { text: "color", style: "property" },
      ]),
    );
  });

  it("keeps an Astro expression open through nested template strings", () => {
    const code = "<p>{`a ${`}`} b`}</p>";

    const tokens = highlightCode(code, "Nested.astro").flat();

    expect(tokens).toEqual(
      expect.arrayContaining([
        { text: "`}`", style: "string" },
        { text: " b`", style: "string" },
      ]),
    );
  });

  it("highlights Vue SFCs across script, template, and style", () => {
    const code = [
      '<script lang="ts">',
      "  let count: number = 1;",
      "</script>",
      "",
      "<template>",
      '  <p v-if="count > 0" :class="badge">{{ { count: 1 } }}</p>',
      "  <span>{{ 'a}}b' }} {{ { inner: 2 }}}</span>",
      "</template>",
      "",
      "<style>",
      "  .badge {",
      "    color: red;",
      "  }",
      "</style>",
    ].join("\n");

    const tokens = highlightCode(code, "Counter.vue").flat();

    expect(tokens).toEqual(
      expect.arrayContaining([
        { text: "let", style: "keyword" },
        { text: "number", style: "type" },
        { text: "template", style: "tag" },
        { text: "v-if", style: "attribute" },
        { text: "count", style: "definition" },
        { text: "1", style: "number" },
        { text: "'a}}b'", style: "string" },
        { text: "inner", style: "definition" },
        { text: "2", style: "number" },
        { text: "badge", style: "class" },
        { text: "color", style: "property" },
      ]),
    );
  });

  it("highlights a Vue SFC that contains an empty interpolation", () => {
    const code = ["<template>", "  <p>{{}} {{ count }}</p>", "</template>"].join("\n");

    const tokens = highlightCode(code, "Empty.vue").flat();

    expect(tokens).toEqual(
      expect.arrayContaining([
        { text: "template", style: "tag" },
        { text: "count", style: "variable" },
      ]),
    );
  });

  it("highlights quoted Vue directive values as code", () => {
    const code = "<template><p v-if=\"count > 0\" :class='badge'>x</p></template>";

    const tokens = highlightCode(code, "Directive.vue").flat();

    expect(tokens).toEqual(
      expect.arrayContaining([
        { text: "count", style: "variable" },
        { text: "0", style: "number" },
        { text: "badge", style: "variable" },
      ]),
    );
    expect(tokens).not.toContainEqual({ text: '"count > 0"', style: "string" });
  });

  it("keeps a Vue interpolation open through nested template strings", () => {
    const code = "<template><p>{{ `a ${`}}`} b` }}</p></template>";

    const tokens = highlightCode(code, "Nested.vue").flat();

    expect(tokens).toEqual(
      expect.arrayContaining([
        { text: "`}}`", style: "string" },
        { text: " b`", style: "string" },
      ]),
    );
  });

  it("highlights TSX code with correct dialect", () => {
    const code = 'const el = <div className="test">hello</div>;';
    const result = highlightCode(code, "test.tsx");

    expect(result).toHaveLength(1);
    const tokens = result[0];

    const constToken = tokens.find((t) => t.text === "const");
    expect(constToken?.style).toBe("keyword");

    const tagToken = tokens.find((t) => t.text === "div");
    expect(tagToken).toBeDefined();
  });

  it("returns unhighlighted tokens for unsupported extensions", () => {
    const code = "hello world\nsecond line";
    const result = highlightCode(code, "test.xyz");

    expect(result).toHaveLength(2);
    expect(result[0]).toEqual([{ text: "hello world", style: null }]);
    expect(result[1]).toEqual([{ text: "second line", style: null }]);
  });

  it("splits multi-line code into separate line arrays", () => {
    const code = "line1\nline2\nline3";
    const result = highlightCode(code, "test.txt");

    expect(result).toHaveLength(3);
  });

  it("handles empty lines", () => {
    const code = "const a = 1;\n\nconst b = 2;";
    const result = highlightCode(code, "test.js");

    expect(result).toHaveLength(3);
    expect(result[1]).toEqual([{ text: "", style: null }]);
  });

  it("returns a single empty line for empty input", () => {
    expect(highlightCode("", "test.ts")).toEqual([[{ text: "", style: null }]]);
  });

  it("returns valid HighlightStyle values for all tokens", () => {
    const validStyles = new Set([
      "keyword",
      "comment",
      "string",
      "number",
      "literal",
      "function",
      "definition",
      "class",
      "type",
      "tag",
      "attribute",
      "property",
      "variable",
      "operator",
      "punctuation",
      "regexp",
      "escape",
      "meta",
      "heading",
      "link",
      null,
    ]);

    const code = '// comment\nconst x: number = 42;\nfunction foo() { return "bar"; }';
    const result = highlightCode(code, "test.ts");

    for (const line of result) {
      for (const token of line) {
        expect(validStyles.has(token.style)).toBe(true);
      }
    }
  });
});

describe("highlightLine", () => {
  it("highlights a single line", () => {
    const tokens = highlightLine("const x = 1;", "test.js");

    expect(tokens.length).toBeGreaterThan(1);
    const keywordToken = tokens.find((t) => t.text === "const");
    expect(keywordToken?.style).toBe("keyword");
  });

  it("returns unhighlighted token for unsupported files", () => {
    const tokens = highlightLine("hello", "test.xyz");

    expect(tokens).toEqual([{ text: "hello", style: null }]);
  });
});

// A code fence that is still streaming: each chunk resumes from the previous highlight.
function streamInChunks(code: string, filename: string, chunkSize: number) {
  const steps: { code: string; result: CodeHighlight; retokenized: number }[] = [];
  let previous: CodeHighlight | null = null;
  for (let end = chunkSize; ; end += chunkSize) {
    const text = code.slice(0, Math.min(end, code.length));
    const result = highlightCodeIncremental(text, filename, previous);
    const kept = previous
      ? result.lines.filter((line, i) => line === previous!.lines[i]).length
      : 0;
    steps.push({ code: text, result, retokenized: result.lines.length - kept });
    previous = result;
    if (text.length === code.length) return steps;
  }
}

function tsModule(lines: number): string {
  const out = ['import { readFile } from "node:fs/promises";', "", "export class Store {"];
  for (let i = 0; out.length < lines - 1; i++) {
    out.push(
      `  /** Entry ${i}: reads and counts. */`,
      `  async read${i}(path: string, limit = ${i * 3}): Promise<number> {`,
      `    const text = await readFile(\`\${path}/${i}.txt\`, "utf8"); // ${i}`,
      `    return text.split(/\\n/).filter((line) => line.length > limit).length + 0x${i.toString(16)};`,
      "  }",
      "",
    );
  }
  out.length = lines - 1;
  out.push("}");
  return out.join("\n");
}

function swiftFile(lines: number): string {
  const out = ["import Foundation", ""];
  for (let i = 0; out.length < lines; i++) {
    out.push(
      `/* block ${i}`,
      "   spans lines */",
      `struct Item${i}: Codable {`,
      `    let name = "item \\(${i})"`,
      `    var count: Int = ${i}`,
      `    func scaled(by factor: Double) -> Double { Double(count) * factor }`,
      "}",
      "",
    );
  }
  out.length = lines;
  return out.join("\n");
}

function pythonModule(lines: number): string {
  const out = ["import os", "", "class Store:"];
  for (let i = 0; out.length < lines; i++) {
    out.push(
      `    def read_${i}(self, path: str, limit: int = ${i * 3}) -> int:`,
      `        """Entry ${i}: reads and counts."""`,
      `        with open(os.path.join(path, f"{${i}}.txt")) as handle:  # ${i}`,
      `            return len([line for line in handle if len(line) > limit]) + 0x${i.toString(16)}`,
      "",
    );
  }
  out.length = lines;
  return out.join("\n");
}

describe("highlightCodeIncremental", () => {
  const cases: [string, string, string][] = [
    ["TypeScript", "block.ts", tsModule(500)],
    ["Swift (stream mode)", "block.swift", swiftFile(500)],
    ["Python", "block.py", pythonModule(500)],
  ];

  for (const [name, filename, code] of cases) {
    it(`streams a 500-line ${name} block with the tokens of a one-shot highlight`, () => {
      const steps = streamInChunks(code, filename, 97);
      for (const step of steps.filter((_, index) => index % 8 === 3)) {
        expect(step.result.lines).toEqual(highlightCode(step.code, filename));
      }
      expect(steps.at(-1)!.result.lines).toEqual(highlightCode(code, filename));
    }, 60_000);
  }

  // Unbalanced C++ (a stray brace, a function without its end, a condition cut in half) that the
  // grammar only gets through with error recovery. Reusing tree nodes from a recovered region gave
  // different tokens than a full parse; resuming before the first error keeps them equal.
  it("matches a one-shot highlight at every chunk of code that needs error recovery", () => {
    const code = readFileSync(new URL("./fixtures/error-recovery.cc.txt", import.meta.url), "utf8");
    for (const step of streamInChunks(code, "block.cc", 40)) {
      expect(step.result.lines).toEqual(highlightCode(step.code, "block.cc"));
    }
  }, 60_000);

  it("re-tokenizes only the end of the text per chunk", () => {
    for (const [filename, code] of [
      ["block.ts", tsModule(500)],
      ["block.swift", swiftFile(500)],
    ]) {
      const steps = streamInChunks(code, filename, 97);
      const retokenized = steps.slice(1).reduce((sum, step) => sum + step.retokenized, 0);
      const lines = steps.slice(1).reduce((sum, step) => sum + step.result.lines.length, 0);
      // From scratch every line of every chunk is tokenized again.
      expect(retokenized / lines).toBeLessThan(0.05);
    }
  }, 60_000);

  it("starts over when the text does not extend the previous text", () => {
    const first = highlightCodeIncremental("const a = 1;\nconst b", "x.ts");
    const edited = highlightCodeIncremental("let a = 1;\nconst b = 2;", "x.ts", first);
    expect(edited.lines).toEqual(highlightCode("let a = 1;\nconst b = 2;", "x.ts"));
    const otherLanguage = highlightCodeIncremental("const a = 1;\nconst b = 2", "x.py", first);
    expect(otherLanguage.lines).toEqual(highlightCode("const a = 1;\nconst b = 2", "x.py"));
  });

  it("returns the previous highlight when the text is unchanged", () => {
    const first = highlightCodeIncremental("const a = 1;", "x.ts");
    expect(highlightCodeIncremental("const a = 1;", "x.ts", first)).toBe(first);
  });

  it("splits unsupported languages into plain lines", () => {
    expect(highlightCodeIncremental("a\nb", "notes.unknown").lines).toEqual([
      [{ text: "a", style: null }],
      [{ text: "b", style: null }],
    ]);
  });
});
