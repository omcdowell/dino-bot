// A synthetic long assistant answer: paragraphs with code fences, lists and reference links, the
// shapes the block splitter treats specially. Deterministic; shared by the splitter parity test
// and the streaming browser journey.

export function makeLongMarkdownAnswer(paragraphs: number): string {
  const parts: string[] = [];
  for (let index = 0; index < paragraphs; index += 1) {
    switch (index % 25) {
      case 5:
        parts.push(
          `\`\`\`ts\nconst value${index} = ${index};\n\nfunction read${index}() {\n  return value${index};\n}\n\`\`\``,
        );
        break;
      case 12:
        parts.push(
          `- item ${index} a\n- item ${index} b\n\n  continued ${index}\n  - nested ${index}`,
        );
        break;
      case 18:
        parts.push(
          `See [reference ${index}][r${index}] for details.\n\n[r${index}]: https://example.com/r/${index}`,
        );
        break;
      case 20:
        parts.push(
          `[lead${index}]: https://example.com/lead/${index}\n\nA [lead][lead${index}] link.`,
        );
        break;
      case 22:
        parts.push(`1. step ${index}\n2. step ${index + 1}\n\n> quoted ${index}`);
        break;
      default:
        parts.push(
          `Paragraph ${index}: the cache entry is **stale** after a write, so \`get\` returns old data and the test fails.`,
        );
    }
  }
  return parts.join("\n\n");
}
