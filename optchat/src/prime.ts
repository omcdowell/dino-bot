const WARM_MS = 4 * 60_000; // Anthropic's short cache lives 5 minutes from its last use.

/** Parallel calls can't read a cache entry that isn't written yet, so one call primes a cold prefix and the rest wait until it answers. */
export function primeFirst() {
  const warm = new Map<string, number | Promise<void>>();
  return async (prefix: string, signal: AbortSignal) => {
    for (let state = warm.get(prefix); state !== undefined; state = warm.get(prefix)) {
      if (typeof state === 'number') {
        if (Date.now() - state < WARM_MS) break;
        warm.delete(prefix);
        continue;
      }
      // A cancelled waiter leaves at once instead of waiting for someone else's primer.
      if (signal.aborted) throw (signal as { reason?: unknown }).reason;
      let wake = () => {};
      const aborted = new Promise<void>(resolve => {
        wake = resolve;
      });
      signal.addEventListener('abort', wake, { once: true });
      await Promise.race([state, aborted]);
      signal.removeEventListener('abort', wake);
      if (signal.aborted) throw (signal as { reason?: unknown }).reason;
    }
    let release = () => {};
    const pending = warm.has(prefix)
      ? undefined
      : new Promise<void>(resolve => {
          release = resolve;
        });
    if (pending) warm.set(prefix, pending);
    return (ok: boolean) => {
      if (ok) {
        for (const [k, at] of warm) if (typeof at === 'number' && Date.now() - at >= WARM_MS) warm.delete(k);
        warm.set(prefix, Date.now());
      } else if (warm.get(prefix) === pending) warm.delete(prefix);
      release();
    };
  };
}
