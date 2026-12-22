/**
 * "Use my pi's models" (DinoBot setting engines.pi.useMyModels): at each daemon start DinoBot's pi
 * dir is brought in line with the user's own pi (sign-ins, models.json, provider packages), so a
 * package the user added or removed since is followed. The work is DinoBot's installer module
 * (DINOBOT_HOME/app/installer/lib/pi-follow.mjs); a host without it (plain Paseo) does nothing.
 * Never throws: a failure is one log line, and bots keep the pi dir as it was.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

interface FollowResult {
  enabled: boolean;
  userDir: string;
  packages: string[] | null;
  errors: string[];
}

export async function syncPiFollow(env: NodeJS.ProcessEnv, log: (line: string) => void): Promise<FollowResult | null> {
  const home = env.DINOBOT_HOME;
  const file = home ? join(home, "app", "installer", "lib", "pi-follow.mjs") : "";
  if (!file || !existsSync(file)) return null;
  try {
    const m = (await import(pathToFileURL(file).href)) as { applyPiFollowFromEnv(env: NodeJS.ProcessEnv): Promise<FollowResult> };
    const r = await m.applyPiFollowFromEnv(env);
    if (r.enabled) log(`[bots] pi follows ${r.userDir}: provider packages ${r.packages === null ? "unchanged" : r.packages.length}${r.errors.length ? `; ${r.errors.join("; ")}` : ""}`);
    return r;
  } catch (e) {
    log(`[bots] pi follow failed: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}
