import { viewBlocks } from './cache.ts';
import { task } from './compaction-task.ts';
import { bytes, NODE, type Compression } from './memory.ts';

/** One text of a summary's prompt; `cache`: the end of the part every call on this view shares (Anthropic's cache mark). */
export interface PromptBlock {
  text: string;
  cache?: boolean;
}

/**
 * One summary line through a one-shot completion that takes a single user message (Claude Code, or an engine's own):
 * the view in its 4-line blocks with the mark on the last whole one, then the task. A line over `accepted` bytes, or
 * no shorter than what it replaces, is asked for again with the long one quoted in the task; the shortest try is kept.
 */
export async function writeLine(input: Compression, accepted: number, ask: (prompt: PromptBlock[]) => Promise<string>): Promise<string> {
  const { blocks, whole } = viewBlocks(input.context);
  const view = blocks.map((text, j) => ({ text, ...(j === whole - 1 ? { cache: true } : {}) })).filter(b => b.text.trim());
  const tries: string[] = [];
  let extra = '';
  for (let attempt = 0; attempt < 5; attempt++) {
    const line = (await ask([...view, { text: task(input) + extra }])).trim().replace(/^\d+\+\d+\|\s*/, '');
    if (!line) throw new Error('Compactor returned no text.');
    tries.push(line);
    if (bytes(line) <= accepted && bytes(line) < bytes(input.source)) break;
    const cut = Buffer.from(line)
      .subarray(0, NODE)
      .toString('utf8')
      .replace(/\uFFFD$/, '');
    extra = `\n\nYour line was:\n${line}\nToo long: it is ${bytes(line)} bytes, over the ${NODE}-byte limit. Write the whole line again for the same <input>, cutting just enough of the least valuable items to fit before this cut:\n${cut}| ← LIMIT`;
  }
  return tries.reduce((a, b) => (bytes(a) <= bytes(b) ? a : b));
}
