import { useEffect } from "react";
import type { OtaReloadGuard } from "./ota-auto-apply";

/**
 * Work in progress that lives only in a screen's memory (an open pairing screen, an attachment
 * being uploaded, voice mode) holds off the automatic OTA restart while it lasts. Work the app
 * already tracks in a store is read from that store instead (ota-entry.native.ts).
 */
const holds = new Map<number, OtaReloadGuard>();
let nextHoldId = 0;

/** Holds off the automatic restart until the returned release is called (once is enough). */
export function holdOtaReload(guard: OtaReloadGuard): () => void {
  const id = nextHoldId++;
  holds.set(id, guard);
  return () => {
    holds.delete(id);
  };
}

/** The guards held right now, each once. */
export function heldOtaReloadGuards(): OtaReloadGuard[] {
  return [...new Set(holds.values())];
}

/** Runs `work` with the restart held off, and releases it however `work` ends. */
export async function withOtaReloadHold<T>(
  guard: OtaReloadGuard,
  work: () => Promise<T>,
): Promise<T> {
  const release = holdOtaReload(guard);
  try {
    return await work();
  } finally {
    release();
  }
}

/** Holds off the automatic restart while `active` is true and the component is mounted. */
export function useOtaReloadHold(guard: OtaReloadGuard, active: boolean): void {
  useEffect(() => (active ? holdOtaReload(guard) : undefined), [guard, active]);
}
