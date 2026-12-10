/**
 * Text of a file shipped as a Metro asset (R6): big data that must not sit in the JS bundle (the
 * Mermaid runtime, Lucide drawings for icons named at run time, non-English strings). Native: the
 * file ships in the app and is read on first use. Metro only splits `import()` into chunks on web,
 * so assets are the native way to keep data out of the bundle Hermes compiles. expo-asset and
 * expo-file-system are loaded on the first read, not when a module that may read an asset loads.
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
  const [{ Asset }, { File }] = await Promise.all([
    import("expo-asset"),
    import("expo-file-system"),
  ]);
  const asset = Asset.fromModule(moduleId);
  await asset.downloadAsync();
  return new File(asset.localUri ?? asset.uri).text();
}
