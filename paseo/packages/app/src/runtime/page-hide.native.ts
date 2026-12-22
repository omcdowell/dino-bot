/** Native has no page to unload; the app's background flush (AppState) covers it. */
export function onPageHide(_listener: () => void): () => void {
  return () => undefined;
}
