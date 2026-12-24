/**
 * Looks after the bots' background imports (pi-optchat import/auto.ts): old chats, summarised beside the live memory.
 * The daemon is there after a reboot and an update, so it, not the runner, sees to it that an import goes on:
 *
 * - `running` without a live runner (just staged, or the computer went down), and `rate-limited`, `out-of-credits` or
 *   `no-model` once the state's own wait is over: the runner is started. `paused` (the user) and `failed` are left alone.
 * - `ready`: the bot's memory is switched to it while the bot is idle: its engine lets the profile go (releaseIdle, as
 *   an engine switch does) and the swap runs under the profile lock. A pi bot's profile is free once its pi process
 *   was stopped for idleness. The next message opens the bot on the new memory; the old one is kept.
 *
 * Never two runners or two switches: the runner's lock file and the profile lock decide, whoever ticks. server/limits.ts
 * does not fit the restarts: it resumes agents by messaging them, and an import is none; its holds are respected
 * (importHeld), so an import never spends the first call after a limit that one of the user's chats waits for.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hostCompactorAt } from "pi-optchat/api";
import { pathToFileURL } from "node:url";
import { backgroundRunner, backgroundState, failBackground, finishBackground } from "pi-optchat/api";
import { resolveBot } from "./cc/provider";
import { withProfileLock } from "./cc/profile-tools";

const TICK_MS = 60_000;
const MAX_WAIT_MS = 3_600_000;

export interface ImportBot {
  bot: string;
  profileDir: string;
}

export interface ImportOwnerOptions {
  bots: () => ImportBot[];
  /** Starts the runner (a process of its own) for this profile. */
  start: (b: ImportBot) => unknown;
  /** Makes the bot's engine let its profile go; throws while the bot is busy. */
  release: (bot: string) => Promise<void>;
  /** One plain line in the bot's chat; false: not possible now, ask again. */
  announce: (bot: string, text: string, id: string) => Promise<boolean>;
  /** Whether a limit holds the account this profile's import uses. */
  held?: (b: ImportBot) => boolean;
  now?: () => number;
  note?: (text: string) => void;
}

/** The bots of a bots folder that have a profile. */
export function importBots(botsRoot: string, optchatHome: string): ImportBot[] {
  if (!existsSync(botsRoot)) return [];
  return readdirSync(botsRoot).flatMap((name) => {
    try {
      return [resolveBot(join(botsRoot, name), botsRoot, optchatHome)];
    } catch {
      return [];
    }
  });
}

/** The engine whose bots share a sign-in with pi's provider of that name. */
const ENGINE_OF: Record<string, string> = { anthropic: "claude-code", "openai-codex": "codex", google: "agy" };
/** Whether a limit (limits.ts snapshot) holds an account the import's provider may share: the import runs on pi's sign-ins. */
export function importHeld(limits: { limits: Record<string, unknown> } | undefined, provider: string): boolean {
  return Object.keys(limits?.limits ?? {}).some((key) => ["pi", "proxy", ENGINE_OF[provider]].includes(key.split(":")[0]));
}
/** The provider of the profile's import model: its own, else the compactor's (setup picks both from one sign-in), else the host's compactor. */
export function importProvider(profileDir: string, hostSettings: string): string {
  try {
    const config = JSON.parse(readFileSync(join(profileDir, "config.json"), "utf8"));
    return (config.importCompactor ?? config.compactor ?? hostCompactorAt(hostSettings))?.provider ?? "";
  } catch {
    return "";
  }
}

/** Starts runners with the installer's lib/importer.mjs (as Onboarding loads its side); undefined on a host without it. */
export function importStarter(env: NodeJS.ProcessEnv): ((b: ImportBot) => Promise<void>) | undefined {
  const file = env.DINOBOT_HOME ? join(env.DINOBOT_HOME, "app", "installer", "lib", "importer.mjs") : "";
  if (!file || !existsSync(file)) return undefined;
  return async ({ profileDir }) => {
    const m = (await import(pathToFileURL(file).href)) as { runImport: (profile: string) => number };
    m.runImport(profileDir.split("/").pop()!);
  };
}

export class ImportOwner {
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  /** The last start per profile: one that changed nothing in the state (it died early) makes the next one wait longer. */
  private readonly starts = new Map<string, { state: string; count: number; next: number }>();
  constructor(private readonly o: ImportOwnerOptions) {
    this.now = o.now ?? Date.now;
  }

  start(): void {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const b of this.o.bots()) await this.look(b).catch((e: Error) => this.o.note?.(`import of ${b.bot}: ${e.message}`));
    } finally {
      this.ticking = false;
    }
  }

  private async look(b: ImportBot): Promise<void> {
    await this.tell(b);
    const state = backgroundState(b.profileDir);
    if (!state || state.status === "paused" || state.status === "failed") return void this.starts.delete(b.profileDir);
    if (state.status === "ready") return this.switch(b);
    if (backgroundRunner(b.profileDir)) return;
    const now = this.now();
    if (Date.parse(state.resumeAfter ?? state.retryAt ?? "") > now) return;
    if (this.o.held?.(b)) return;
    const seen = JSON.stringify(state);
    const last = this.starts.get(b.profileDir);
    const same = last?.state === seen ? last : undefined;
    if (same && now < same.next) return;
    const count = (same?.count ?? 0) + 1;
    this.starts.set(b.profileDir, { state: seen, count, next: now + Math.min(MAX_WAIT_MS, TICK_MS * 2 ** count) });
    this.o.note?.(`import of ${b.bot}: starting its runner (was ${state.status})`);
    await this.o.start(b);
  }

  private async switch(b: ImportBot): Promise<void> {
    try {
      await this.o.release(b.bot);
      await withProfileLock(b.profileDir, b.bot, () => {
        // Another daemon or /optchat import finish may have been first.
        if (backgroundState(b.profileDir)?.status !== "ready") return;
        try {
          const job = finishBackground(b.profileDir);
          mkdirSync(dirname(lineFile(b)), { recursive: true });
          writeFileSync(lineFile(b), JSON.stringify({ id: job.id, added: job.added }));
        } catch (error) {
          failBackground(b.profileDir, (error as Error).message);
          throw new SwitchError((error as Error).message);
        }
      });
    } catch (error) {
      // The bot is in a turn, or its pi process holds the profile: the next tick asks again.
      if (error instanceof SwitchError) throw error;
      return;
    }
    await this.tell(b);
  }

  /** The line of a finished switch is kept in a file until the chat has it. */
  private async tell(b: ImportBot): Promise<void> {
    if (!existsSync(lineFile(b))) return;
    const { id, added } = JSON.parse(readFileSync(lineFile(b), "utf8")) as { id: string; added: number };
    const text = `Your old chats are in: ${added.toLocaleString("en-US")} messages imported. The bot knows them from its next reply.`;
    if (await this.o.announce(b.bot, text, `import-${id}`)) rmSync(lineFile(b), { force: true });
  }
}

class SwitchError extends Error {}
const lineFile = (b: ImportBot) => join(b.profileDir, "imports", "switched.json");
