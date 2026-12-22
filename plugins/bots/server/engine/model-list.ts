/**
 * The account's model list, for a summary: what the provider's shared cache has now, else waited for. A daemon that
 * just started opens its bots, and their pending summaries, before the list was read; a name made up then may be one
 * the account does not have. Only summaries wait: opening a bot and its turns never do.
 */

/** Longest wait of one summary for the list (`agy models` takes about 2 s, Codex's `model/list` less). */
const WAIT_MS = 20_000;
/** After a wait that ran out, the next summaries (that one's fallback first) do not wait again this long; as the caches rest after a failure. */
const REST_MS = 60_000;

const stopped = () => new DOMException("The summary was stopped", "AbortError");

/**
 * `now` looks, `load` reads (one read however many ask: the cache's `get`). The returned function gives the list, or
 * null when it could not be read in time; it rejects only when `signal` stops the summary.
 */
export function modelListWait<T>(now: () => T[] | null, load: (() => Promise<T[]>) | undefined, waitMs = WAIT_MS): (signal?: AbortSignal) => Promise<T[] | null> {
  let restUntil = 0;
  return async (signal) => {
    if (signal?.aborted) throw stopped();
    const had = now();
    if (had?.length) return had;
    if (!load || Date.now() < restUntil) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stop: (() => void) | undefined;
    try {
      const list = await Promise.race([
        load().catch(() => null),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            restUntil = Date.now() + REST_MS;
            resolve(null);
          }, waitMs);
        }),
        new Promise<never>((_, reject) => {
          stop = () => reject(stopped());
          signal?.addEventListener("abort", stop, { once: true });
        }),
      ]);
      return list?.length ? list : null;
    } finally {
      clearTimeout(timer);
      if (stop) signal?.removeEventListener("abort", stop);
    }
  };
}
