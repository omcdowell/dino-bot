import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { splitHtmlishMarkdown } from "./html-ish";
import { HTMLISH_PARITY_MESSAGES } from "./__fixtures__/htmlish-messages";

// The golden is splitHtmlishMarkdown's output for the fixture messages before the no-`<` fast path.
// It must not change: a part list that differs renders differently.
const GOLDEN = path.join(__dirname, "__fixtures__/htmlish-messages.golden.json");

describe("splitHtmlishMarkdown parity", () => {
  it("has 50 fixture messages", () => {
    expect(HTMLISH_PARITY_MESSAGES).toHaveLength(50);
  });

  it("returns the recorded parts for every fixture message", () => {
    const actual = HTMLISH_PARITY_MESSAGES.map((message) => splitHtmlishMarkdown(message));
    expect(actual).toEqual(JSON.parse(readFileSync(GOLDEN, "utf8")));
  });

  it("returns a message without `<` as one markdown part, unchanged", () => {
    let seed = 12345;
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const alphabet = [
      "a",
      " ",
      "\n",
      "\r\n",
      "`",
      "```",
      "~~~",
      "&",
      "&amp;",
      ">",
      "*",
      "-",
      "|",
      "]",
      "é",
      "🚀",
      "\t",
    ];
    for (let run = 0; run < 2_000; run += 1) {
      let text = "";
      const length = Math.floor(random() * 60);
      for (let index = 0; index < length; index += 1) {
        text += alphabet[Math.floor(random() * alphabet.length)];
      }
      expect(splitHtmlishMarkdown(text), JSON.stringify(text)).toEqual(
        text ? [{ kind: "markdown", text }] : [],
      );
    }
  });
});
