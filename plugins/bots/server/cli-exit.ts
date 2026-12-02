/**
 * Exit a CLI only after stdout and stderr are flushed. `process.exit()` straight after
 * `process.stdout.write()` drops whatever is still queued when stdout is a pipe (Node writes to
 * pipes asynchronously): `bot-worker list --all | jq` got JSON cut at 64 KiB or so. A write's
 * callback runs once it and every write before it are flushed, so an empty write with a callback
 * on each stream is the drain point.
 *
 * Imports carry `.ts` extensions (none here) so the bin/*.mjs wrappers can run this with Node type stripping.
 */
export async function flushStdio(streams: ReadonlyArray<NodeJS.WritableStream> = [process.stdout, process.stderr]): Promise<void> {
  await Promise.all(
    streams.map(
      (stream) =>
        new Promise<void>((resolve) => {
          try {
            // Resolves on success and on error (EPIPE: the reader went away; nothing more to flush).
            stream.write("", () => resolve());
          } catch {
            resolve();
          }
        }),
    ),
  );
}

/** Flush stdout/stderr, then exit with `code`. */
export async function exitAfterFlush(code: number): Promise<never> {
  process.exitCode = code;
  await flushStdio();
  process.exit(code);
}
