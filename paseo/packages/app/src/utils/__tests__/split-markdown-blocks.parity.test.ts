import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { HTMLISH_PARITY_MESSAGES } from "../../components/markdown/__fixtures__/htmlish-messages";
import { makeLongMarkdownAnswer } from "../__fixtures__/markdown/long-answer";
import { splitMarkdownBlocks } from "../split-markdown-blocks";

// Digests of splitMarkdownBlocks output, the same with the `]:` guard and without it. Recorded
// again when a definition-only block stopped folding into the block above (it now folds below).
// A changed digest is a changed split: the reader would see different blocks.
function digest(texts: readonly string[]): string {
  const hash = createHash("sha256");
  for (const text of texts) hash.update(JSON.stringify(splitMarkdownBlocks(text)));
  return hash.digest("hex");
}

describe("splitMarkdownBlocks parity", () => {
  it("splits the 50 html-ish fixture messages as before", () => {
    expect(digest(HTMLISH_PARITY_MESSAGES)).toBe(
      "cb3dd940daf113278929cb12585b1447f9bf12a4cdcbe03bac021614c838997c",
    );
  });

  it("splits a 500-paragraph answer and 250 of its streaming prefixes as before", () => {
    const answer = makeLongMarkdownAnswer(500);
    const prefixes = Array.from({ length: 250 }, (_, step) =>
      answer.slice(0, Math.round((answer.length * (step + 1)) / 250)),
    );
    expect(digest(prefixes)).toBe(
      "309cdfdd9c1c4e1632cff70ce0d2407f07595262b2b78a7f3056ebf5be2054c5",
    );
  });
});
