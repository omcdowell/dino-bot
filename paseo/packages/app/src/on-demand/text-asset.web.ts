/**
 * Web: the asset is a separate file the browser fetches the first time it is needed (R6).
 * expo-asset is loaded on the first read, not when a module that may read an asset loads.
 */
const cache = new Map<number, Promise<string>>();

export function readTextAsset(moduleId: number): Promise<string> {
  let pending = cache.get(moduleId);
  if (!pending) {
    pending = load(moduleId);
    pending.catch(() => cache.delete(moduleId));
    cache.set(moduleId, pending);
  }
  return pending;
}

async function load(moduleId: number): Promise<string> {
  const { Asset } = await import("expo-asset");
  const response = await fetch(Asset.fromModule(moduleId).uri);
  if (!response.ok) throw new Error(`asset ${response.url}: HTTP ${response.status}`);
  return response.text();
}
