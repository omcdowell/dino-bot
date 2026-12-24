/**
 * Claude Code for pi bots' summaries (CS1). pi-optchat writes a pi bot's summaries inside the pi process, whose only way
 * to Claude is pi's own Anthropic sign-in. This lets it ask the daemon for the call the other engines' summaries use
 * (claude-route.ts), so the model fallback, cache mark and sign-in are the same and the Agent SDK is loaded once.
 *
 * A Unix socket in the bots root that only this user can open; pi bots' chats get its path in OPTCHAT_CLAUDE_CODE
 * (index.server.ts; pi-optchat's src/claude-code.ts is the other end). One route: POST /complete, a ClaudeCodeRequest,
 * answered with a ClaudeCodeAnswer. It answers only for a bot's folder and a Claude model, and `missing` when there is
 * no Claude Code here, on which pi-optchat goes on as it does without DinoBot. A caller that hangs up stops the call.
 */
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ClaudeCodeAnswer, ClaudeCodeRequest } from "pi-optchat/api";
import type { ClaudeComplete } from "./claude-complete";
import { claudeCodeRoute } from "./claude-route";
import type { OwnClaude } from "./memory-host";
import { resolveBot } from "./provider";

/** Unix socket paths end at 104 bytes (macOS) or 108 (Linux). */
const PATH_MAX_BYTES = 100;
/** Far over a view (at most a few hundred KB) and its task. */
const BODY_MAX = 8 * 1024 * 1024;

export function helperSocketPath(botsRoot: string): string {
  const path = join(botsRoot, ".claude-summaries.sock");
  if (Buffer.byteLength(path) <= PATH_MAX_BYTES) return path;
  return join(tmpdir(), `dinobot-${createHash("sha256").update(botsRoot).digest("hex").slice(0, 16)}`, "claude.sock");
}

export interface ClaudeHelperOptions {
  botsRoot: string;
  optchatHome: string;
  env: () => NodeJS.ProcessEnv;
  warn?: (line: string) => void;
  /** Test seams: the call; whether this computer has Claude Code. */
  complete?: ClaudeComplete;
  installed?: () => boolean;
}

function readRequest(body: string): ClaudeCodeRequest | null {
  try {
    const r = JSON.parse(body) as Partial<ClaudeCodeRequest> | null;
    if (!r || typeof r.cwd !== "string" || typeof r.model !== "string" || !/^claude-[\w.-]+$/.test(r.model)) return null;
    if (typeof r.thinking !== "string" || typeof r.system !== "string" || !Array.isArray(r.prompt) || !r.prompt.length) return null;
    if (!r.prompt.every((b) => typeof b?.text === "string")) return null;
    return { cwd: r.cwd, model: r.model, thinking: r.thinking, system: r.system, prompt: r.prompt.map((b) => ({ text: b.text, ...(b.cache === true ? { cache: true } : {}) })) };
  } catch {
    return null;
  }
}

export class ClaudeHelper {
  private readonly server: Server;
  private readonly routes = new Map<string, OwnClaude>();
  private listening: string | null = null;
  /** Settles when it listens, or cannot (then `path` stays null and pi bots' summaries stay in pi). */
  readonly ready: Promise<void>;

  constructor(private readonly opts: ClaudeHelperOptions) {
    this.server = createServer((req, res) => void this.handle(req, res));
    this.ready = this.listen(helperSocketPath(opts.botsRoot));
  }

  /** The socket's path while it listens. */
  get path(): string | null {
    return this.listening;
  }

  private listen(path: string): Promise<void> {
    return new Promise((done) => {
      const failed = (error: unknown) => {
        this.listening = null;
        this.opts.warn?.(`[bots] Claude Code summaries for pi bots are off: ${(error as Error).message}`);
        done();
      };
      this.server.on("error", failed);
      try {
        // Its folder first: a private one in the temp folder, or the bots root as it is.
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        const dir = lstatSync(dirname(path));
        if (!dir.isDirectory() && !path.startsWith(this.opts.botsRoot)) throw new Error(`${dirname(path)} is not a folder`);
        if (process.getuid && dir.uid !== process.getuid()) throw new Error(`${dirname(path)} belongs to another user`);
        try {
          // Left by a daemon that was killed; anything but a socket stays, and listening fails.
          if (lstatSync(path).isSocket()) unlinkSync(path);
        } catch {}
        this.server.listen(path, () => {
          try {
            chmodSync(path, 0o600);
            this.listening = path;
            done();
          } catch (error) {
            this.server.close();
            failed(error);
          }
        });
        this.server.unref();
      } catch (error) {
        failed(error);
      }
    });
  }

  private route(cwd: string): OwnClaude {
    const { bot, profileDir } = resolveBot(cwd, this.opts.botsRoot, this.opts.optchatHome);
    const key = `${bot}\n${profileDir}`;
    let route = this.routes.get(key);
    if (!route) this.routes.set(key, (route = claudeCodeRoute({ dir: profileDir, botDir: join(this.opts.botsRoot, bot), env: this.opts.env, complete: this.opts.complete, installed: this.opts.installed })));
    return route;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    res.on("error", () => {});
    const answer = (status: number, body: ClaudeCodeAnswer) => {
      if (res.destroyed || res.headersSent) return;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method !== "POST" || req.url !== "/complete") return answer(404, { error: "not found" });
      const parts: Buffer[] = [];
      let size = 0;
      for await (const part of req) {
        size += (part as Buffer).length;
        if (size > BODY_MAX) return answer(413, { error: "the request is too large" });
        parts.push(part as Buffer);
      }
      const ask = readRequest(Buffer.concat(parts).toString("utf8"));
      if (!ask) return answer(400, { error: "not a summary request for a Claude model" });
      let route: OwnClaude;
      try {
        route = this.route(ask.cwd);
      } catch (error) {
        return answer(200, { error: (error as Error).message, missing: true });
      }
      const missing = route.missing?.();
      if (missing) return answer(200, { error: missing, missing: true });
      const r = await route.run({ model: ask.model, thinking: ask.thinking }, ask.system, ask.prompt, gone.signal);
      answer(200, "text" in r ? { text: r.text, ...(r.model ? { model: r.model } : {}), ...(r.tokens ? { tokens: r.tokens } : {}), costUsd: r.costUsd ?? null } : { error: r.error });
    } catch (error) {
      answer(200, { error: String((error as Error)?.message ?? error) });
    }
  }

  /** Stops listening (its socket file goes with it) and the calls under way. */
  close(): void {
    this.listening = null;
    this.server.close();
    this.server.closeAllConnections();
  }
}
