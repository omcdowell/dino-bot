import type { OtaPreview } from "./preview-start";

/** Web and desktop never run a preview. */
export const runningOtaPreview: OtaPreview | null = null;

export function startApp(loadApp: () => void): void {
  loadApp();
}
