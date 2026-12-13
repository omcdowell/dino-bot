// The composer-overlap check's data: a closed Claude Code chat (provider `optchat-cc`) of the
// group-chat fixture's bot "bravo" (not "alpha": chat-search-history's archived chat and log are
// alpha's, and a live alpha chat would take its search hit), seeded in the daemon's home, on the reported model
// (claude-opus-5-5, medium; the bots menu labelled it "Claude Code · claude-opus-5-5 · medium" until
// CO3 drew it as the app's model chip: "Opus 5.5" and a muted "Medium", as in v0.1.22). The plugin lists a Claude Code chat only when it finds a `claude`
// binary (an unavailable provider's chats are left out of the agent list, and the app then never
// opens the chat): DINOBOT_CLAUDE_BIN points it at a stub that only exits, so no real Claude Code
// can start. Opening the chat resumes it, but with idle-stop on (the default) a quiet chat starts no
// engine until a message comes; the check sends none.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// A UUID: the daemon resumes only those (opening the chat resumes it).
export const BOT_CHAT_ID = "c0c0a1e2-0b0e-4c0a-9d0e-5ca1ab1e0001";
export const BOT_CHAT_MODEL = "claude-opus-5-5";
export const BOT_CHAT_THINKING = "medium";
/**
 * The words of the bots menu's chip for this chat: the app's short model name and thinking level
 * (the stub `claude` lists no models, so both come from the ids; app plugins/composer-model-chip).
 */
export const BOT_CHAT_LABEL = "Opus 5.5 Medium";
const BOT = "bravo";
const AT = "2026-12-12T03:00:00.000Z";

/**
 * Writes the bot chat's record in the daemon home and the stub `claude` under `dir`.
 * Returns the daemon env that points the bots plugin at the stub.
 * @param {{ dir: string, daemonHome: string, botsRoot: string }} o
 */
export function seedBotChat(o) {
  mkdirSync(o.dir, { recursive: true });
  const stub = join(o.dir, "claude");
  writeFileSync(stub, "#!/bin/sh\necho 'the ios-sim layer runs no Claude Code' >&2\nexit 1\n");
  chmodSync(stub, 0o755);
  const agents = join(o.daemonHome, "agents");
  mkdirSync(agents, { recursive: true });
  writeFileSync(
    join(agents, `${BOT_CHAT_ID}.json`),
    `${JSON.stringify({
      id: BOT_CHAT_ID,
      provider: "optchat-cc",
      cwd: join(o.botsRoot, BOT),
      createdAt: AT,
      updatedAt: AT,
      lastActivityAt: AT,
      title: "Bravo",
      labels: { bot: BOT },
      lastStatus: "closed",
      config: { model: BOT_CHAT_MODEL, thinkingOptionId: BOT_CHAT_THINKING },
      persistence: null,
    })}\n`,
  );
  return { DINOBOT_CLAUDE_BIN: stub };
}
