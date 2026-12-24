/**
 * An unmerged preview (scripts/ota-preview.sh --unmerged) must never lock the person out of the app.
 *
 * expo-updates only recovers by itself from a preview that dies before its first screen, the first
 * time it runs: it marks it failed and starts the previous update (ErrorRecovery.swift). Once a
 * preview has drawn a screen, it counts as working and expo-updates starts it again after every
 * crash. So a preview counts its own starts, and a start that is followed by the app going to the
 * background did not crash. After PREVIEW_CRASH_LIMIT starts in a row without that, the preview
 * steps aside for the JS built into the app, which can then fetch whatever the daemon serves next.
 */
export const PREVIEW_CRASH_LIMIT = 2;

export interface OtaPreview {
  /** What the person sees: the branch and its commit. */
  name: string;
}

export interface PreviewStarts {
  updateId: string;
  /** Starts of this preview since it last reached the background. */
  unfinished: number;
}

/** The preview a manifest was published as (ota-publish.mjs --preview), or null for normal JS. */
export function previewOfManifest(manifest: unknown): OtaPreview | null {
  if (typeof manifest !== "object" || manifest === null || !("metadata" in manifest)) return null;
  const { metadata } = manifest;
  if (typeof metadata !== "object" || metadata === null || !("preview" in metadata)) return null;
  return typeof metadata.preview === "string" && metadata.preview
    ? { name: metadata.preview }
    : null;
}

export function parsePreviewStarts(raw: unknown): PreviewStarts | null {
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw) as Partial<PreviewStarts> | null;
    return typeof value?.updateId === "string" && typeof value.unfinished === "number"
      ? { updateId: value.updateId, unfinished: value.unfinished }
      : null;
  } catch {
    return null;
  }
}

/** Whether this start of a preview may go ahead, and what to remember about it. */
export function decidePreviewStart(
  updateId: string,
  previous: PreviewStarts | null,
): { stepAside: boolean; starts: PreviewStarts } {
  const unfinished = previous?.updateId === updateId ? previous.unfinished : 0;
  if (unfinished >= PREVIEW_CRASH_LIMIT) {
    return { stepAside: true, starts: { updateId, unfinished } };
  }
  return { stepAside: false, starts: { updateId, unfinished: unfinished + 1 } };
}

/** The iPhone as a start of the app sees it: the real react-native and expo-updates, or a test's fake. */
export interface PreviewPhone {
  os: string;
  /** NSUserDefaults, not AsyncStorage: read synchronously, before anything of the preview runs, and
   * a value set just before a crash is kept. */
  settings: { get(key: string): unknown; set(values: Record<string, unknown>): void };
  appState: { addEventListener(type: "change", listener: (state: string) => void): unknown };
  appRegistry: { registerComponent(name: string, provider: () => () => null): unknown };
  updates: {
    isEnabled: boolean;
    isEmbeddedLaunch: boolean;
    updateId: string | null;
    manifest: unknown;
    setUpdateURLAndRequestHeadersOverride(override: null): void;
    reloadAsync(): Promise<void>;
  };
}

export const PREVIEW_STARTS_KEY = "paseo.ota.preview-starts";

/** The unmerged preview that is running, or null (every normal update and the built-in JS). */
export function runningPreview(updates: PreviewPhone["updates"]): OtaPreview | null {
  return updates.isEnabled && !updates.isEmbeddedLaunch
    ? previewOfManifest(updates.manifest)
    : null;
}

/**
 * The first thing every start of the app does. A normal update and the built-in JS only load the app.
 * A preview counts this start first; one that kept crashing steps aside for the built-in JS and loads
 * nothing more, or both would set up the native modules at once (react-native-unistyles crashed on it).
 */
export function startApp(phone: PreviewPhone, loadApp: () => void): void {
  const { settings, updates } = phone;
  const { updateId } = updates;
  if (phone.os !== "ios" || !updateId || !runningPreview(updates)) return loadApp();

  const write = (next: PreviewStarts) =>
    settings.set({ [PREVIEW_STARTS_KEY]: JSON.stringify(next) });
  const previous = parsePreviewStarts(settings.get(PREVIEW_STARTS_KEY));
  const { stepAside, starts } = decidePreviewStart(updateId, previous);
  write(starts);

  if (stepAside) {
    // The native side still asks this JS for its root view; without one React Native crashes the app
    // ("main" has not been registered) before the built-in JS is up.
    phone.appRegistry.registerComponent("main", () => () => null);
    // Without the override, expo-updates starts the JS built into the app (ota-sync.ts, header).
    updates.setUpdateURLAndRequestHeadersOverride(null);
    updates.reloadAsync().catch((error) => {
      // The override is gone already, so the next cold start runs the built-in JS.
      console.error("[ota] could not leave the crashing preview now", error);
    });
    return;
  }

  let { unfinished } = starts;
  phone.appState.addEventListener("change", (state) => {
    if (state === "background") unfinished = 0;
    // Back in front: from here a crash counts again.
    else if (state === "active") unfinished = Math.max(unfinished, 1);
    else return;
    write({ updateId, unfinished });
  });
  loadApp();
}
