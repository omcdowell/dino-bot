/**
 * Applying a downloaded OTA update by itself (the owner's choice, 22 Dec): when the app comes back
 * to the foreground after at least OTA_AUTO_APPLY_AFTER_BACKGROUND_MS in the background, and a
 * verified update is READY (the one Settings → About shows as "Update <id> ready"), the app
 * restarts its JS on it, the same as the "Restart to apply" button.
 *
 * Why: iOS can keep one app process alive for days (OA1 saw 37 h), and expo-updates only runs a
 * downloaded update at the next start of the JS, so without this an update could wait for days.
 *
 * A restart of the JS keeps everything the app saves to disk (drafts, the outbox, dictations
 * whose audio is saved) but loses what lives only in memory. Each OtaReloadGuard names one kind of
 * such work; while any is present the app skips the automatic restart and leaves the button.
 * This module is pure (no React Native), so the policy is unit-tested on its own.
 */

/** Time in the background (not `inactive`) after which a READY update is applied on return. */
export const OTA_AUTO_APPLY_AFTER_BACKGROUND_MS = 15 * 60 * 1000;

/** Work a restart of the JS would lose. */
export type OtaReloadGuard =
  /** A pairing screen or sheet is open (scan, paste link, add host, host confirmation). */
  | "pairing"
  /** The provider sign-in screen is open. */
  | "sign-in"
  /** A composer is reading, saving or uploading an attachment. */
  | "attachment"
  /** Voice mode is on (a live conversation). */
  | "voice"
  /** A dictation is recording or transcribing, or has audio not yet on disk. */
  | "dictation"
  /** A sent message's first save has not finished. */
  | "outbox-saving"
  /** A draft change has not reached disk. */
  | "draft-saving"
  /** Messages queued in the app (daemon without a queue): kept only in memory. */
  | "client-queue";

export type OtaAutoApplySkipReason =
  | "not-native"
  | "short-background"
  | "no-ready-update"
  | "guarded";

export type OtaAutoApplyDecision =
  | { apply: true; updateId: string; backgroundMs: number }
  | {
      apply: false;
      reason: OtaAutoApplySkipReason;
      backgroundMs: number;
      guards?: OtaReloadGuard[];
    };

export function decideOtaAutoApply(input: {
  /** Platform.OS: only "ios" and "android" run expo-updates. */
  platform: string;
  /** Time spent in the `background` state since the app was last active. */
  backgroundMs: number;
  /** The verified READY update (the About row's update), or null. */
  readyUpdateId: string | null;
  guards: readonly OtaReloadGuard[];
}): OtaAutoApplyDecision {
  const { backgroundMs } = input;
  if (input.platform !== "ios" && input.platform !== "android") {
    return { apply: false, reason: "not-native", backgroundMs };
  }
  if (backgroundMs < OTA_AUTO_APPLY_AFTER_BACKGROUND_MS) {
    return { apply: false, reason: "short-background", backgroundMs };
  }
  if (!input.readyUpdateId) return { apply: false, reason: "no-ready-update", backgroundMs };
  if (input.guards.length > 0) {
    return { apply: false, reason: "guarded", backgroundMs, guards: [...input.guards] };
  }
  return { apply: true, updateId: input.readyUpdateId, backgroundMs };
}

/**
 * Adds up the time spent in the `background` state between two `active` states. `inactive`
 * (Control Center, a system sheet, the app switcher) does not count: the app is still on screen.
 */
export class BackgroundTimer {
  private since: number | null = null;
  private total = 0;

  constructor(private readonly now: () => number) {}

  /** Feeds an AppState change. Returns the background time on `active`, else null. */
  change(state: string): number | null {
    const at = this.now();
    if (this.since !== null && state !== "background") {
      this.total += Math.max(0, at - this.since);
      this.since = null;
    }
    if (state === "background") {
      this.since ??= at;
      return null;
    }
    if (state !== "active") return null;
    const backgroundMs = this.total;
    this.total = 0;
    return backgroundMs;
  }
}

/** The one log line for a decision, or null when there is nothing worth a line. */
export function otaAutoApplyLogLine(decision: OtaAutoApplyDecision): string | null {
  if (
    !decision.apply &&
    (decision.reason === "not-native" || decision.reason === "short-background")
  ) {
    return null;
  }
  const minutes = Math.round(decision.backgroundMs / 60_000);
  if (decision.apply) {
    return `auto-apply ${decision.updateId.slice(0, 8)} after ${minutes} min in background`;
  }
  if (decision.reason === "guarded") {
    return `auto-apply skipped after ${minutes} min in background: ${decision.guards?.join(",")}`;
  }
  return `auto-apply skipped after ${minutes} min in background: ${decision.reason}`;
}
