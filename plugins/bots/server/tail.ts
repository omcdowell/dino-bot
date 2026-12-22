import { open } from "node:fs/promises";

/** Whole lines from the last `limit` bytes of a file (none if it does not exist). A cut first line is dropped. */
export async function tailLines(path: string, limit: number): Promise<string[]> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - limit);
    const buffer = Buffer.alloc(size - start);
    let read = 0;
    while (read < buffer.length) {
      const { bytesRead } = await handle.read(buffer, read, buffer.length - read, start + read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    const lines = buffer.subarray(0, read).toString("utf8").split("\n");
    if (start > 0) lines.shift();
    return lines.filter((line) => line.trim());
  } finally {
    await handle.close();
  }
}

/**
 * The lines of a file, last one first, read in blocks from the end: only as far back as the caller goes on asking, and
 * a line longer than a block (a big image in a transcript) is still whole. None if the file does not exist.
 */
export async function* linesFromEnd(path: string, block = 64 * 1024): AsyncGenerator<string> {
  const handle = await open(path, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!handle) return;
  try {
    let pos = (await handle.stat()).size;
    /** What is known of the line whose start is not read yet, in file order. */
    let rest: Buffer[] = [];
    while (pos > 0) {
      const want = Math.min(block, pos);
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(want), 0, want, pos - want);
      if (bytesRead < want) return; // cut short meanwhile
      pos -= want;
      let end = want;
      for (let nl: number; end > 0 && (nl = buffer.lastIndexOf(10, end - 1)) >= 0; end = nl) {
        const line = Buffer.concat([buffer.subarray(nl + 1, end), ...rest]).toString("utf8");
        rest = [];
        if (line.trim()) yield line;
      }
      if (end > 0) rest.unshift(buffer.subarray(0, end));
    }
    const first = Buffer.concat(rest).toString("utf8");
    if (first.trim()) yield first;
  } finally {
    await handle.close();
  }
}
