import { realpathSync } from "node:fs";
import path from "node:path";
import type { Logger } from "pino";
import type {
  AgentProvider,
  AgentStreamEvent,
  StoredChatMessage,
  StoredMessageSearch,
} from "../../agent-sdk-types.js";
import type {
  AgentHistoryPage,
  AgentHistoryRow,
  AgentHistorySelector,
} from "../../agent-history.js";

/**
 * The history of a bot's pi chat (DinoBot). A bot's messages live in its OptChat log, whichever engine it ran on;
 * pi's session file only holds the turns since the bot came to pi. So a bot's pi chat replays the log, page by page,
 * through the reader the bots plugin gives its own engines' chats, and pi's session adds no rows: a message that is
 * in both shows once. A pi agent that is not a bot has no BotHistory and replays its session as before.
 */

/** Reads any bot's log (agent-history.ts); null when nothing registered can (the bots plugin is not loaded). */
export interface BotLog {
  readPage(
    bot: string,
    select: AgentHistorySelector,
    hidden: BotHidden,
  ): Promise<AgentHistoryPage | null>;
  search(
    bot: string,
    input: StoredMessageSearch,
    hidden: BotHidden,
  ): Promise<StoredChatMessage[] | null>;
}

/** Log ranges [from, to) this chat rewound past, as the plugin's engines keep them. */
export type BotHidden = Array<[number, number]>;

const PAGE_ROWS = 200;

export class BotHistory {
  /** Until a replay says otherwise there may be more: a session resumed without one still pages back. */
  private older = true;

  constructor(
    private readonly bot: string,
    private readonly log: BotLog,
    private readonly logger: Logger,
    private hidden: BotHidden = [],
  ) {}

  /**
   * What the chat's own handle carries: the same persistence the bot's chats on other engines have, so the rewound
   * ranges survive a restart and all the bot's chats name one history (chat-search/chats.ts chatHistoryKey).
   */
  metadata(): {
    pluginProviderPersistence: { version: number; data: { bot: string; hidden?: BotHidden } };
  } {
    const data = this.hidden.length ? { bot: this.bot, hidden: this.hidden } : { bot: this.bot };
    return { pluginProviderPersistence: { version: 1, data } };
  }

  hasOlder(): boolean {
    return this.older;
  }

  async page(select: AgentHistorySelector): Promise<AgentHistoryPage> {
    const page = await this.log.readPage(this.bot, select, this.hidden);
    if (!page) throw new Error(`Nothing can read the history of bot ${this.bot}`);
    return page;
  }

  async search(input: StoredMessageSearch): Promise<StoredChatMessage[] | null> {
    return await this.log.search(this.bot, input, this.hidden);
  }

  /**
   * The newest page as timeline events; older ones are read when asked for. Null when nothing can read logs (the bots
   * plugin is not loaded): the chat then shows pi's own session rather than nothing. A read that fails throws, as on
   * any engine: a part of the history must not pass for all of it.
   */
  async replay(provider: AgentProvider): Promise<AgentStreamEvent[] | null> {
    const page = await this.log.readPage(this.bot, { before: null, limit: PAGE_ROWS }, this.hidden);
    this.older = page?.older ?? false;
    if (!page) {
      this.logger.warn({ bot: this.bot }, "Nothing can read bot logs; replaying pi's session only");
      return null;
    }
    return page.rows.map(({ item, timestamp, position }) => ({
      type: "timeline" as const,
      provider,
      item,
      timestamp,
      position,
    }));
  }

  /**
   * The log row of a message a person rewinds: by its row id (a row shown from the log), or by its receipt, the id
   * pi-optchat gives a message both in the log and in pi's session (a row pi added live).
   */
  async findUserRow(message: { id: string; receipt?: string }): Promise<AgentHistoryRow | null> {
    const isUser = (row: AgentHistoryRow) => row.item.type === "user_message";
    const { rows } = await this.page({ ids: [message.id] });
    const byId = rows.find(isUser);
    if (byId || !message.receipt) return byId ?? null;
    let before: number | null = null;
    for (;;) {
      const page: AgentHistoryPage = await this.page({ before, limit: PAGE_ROWS });
      const row = page.rows.find((r) => isUser(r) && receiptOf(r) === message.receipt);
      if (row) return row;
      const first = page.rows[0]?.position.start;
      if (!page.older || first === undefined || (before !== null && first >= before)) return null;
      before = first;
    }
  }

  /** Hides `row` and everything after it. The log keeps them, as a rewind on any engine does. */
  async hideFrom(row: AgentHistoryRow): Promise<void> {
    const newest = await this.page({ before: null, limit: 1 });
    const from = row.position.start - 1;
    const to = Math.max(row.position.end, newest.rows.at(-1)?.position.end ?? 0);
    const kept = this.hidden.filter(([start]) => start < from);
    const last = kept.at(-1);
    this.hidden =
      last && last[1] >= from
        ? [...kept.slice(0, -1), [last[0], Math.max(last[1], to)]]
        : [...kept, [from, to]];
  }
}

/** The session methods the agent manager pages a chat with; only a bot's chat has them. */
export function botHistoryMethods(history: BotHistory): {
  hasOlderHistory(): boolean;
  readHistoryPage(select: AgentHistorySelector): Promise<AgentHistoryPage>;
} {
  return {
    hasOlderHistory: () => history.hasOlder(),
    readHistoryPage: (select) => history.page(select),
  };
}

export function receiptOf(row: AgentHistoryRow): string | undefined {
  return row.item.type === "user_message" ? row.item.clientMessageId : undefined;
}

/**
 * The bot whose folder `cwd` is (`<bots root>/<bot>`), or null. The root as the bots plugin finds it
 * (plugins/bots/server/data-root.mjs): PASEO_BOTS_ROOT, else DINOBOT_HOME/data/bots; neither on a plain Paseo host.
 */
export function botOfFolder(
  cwd: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const home = env.DINOBOT_HOME?.trim();
  const root = env.PASEO_BOTS_ROOT?.trim() || (home ? path.join(home, "data", "bots") : "");
  if (!root || !cwd) return null;
  const dir = realDir(cwd);
  return path.dirname(dir) === realDir(root) ? path.basename(dir) : null;
}

function realDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

export function hiddenRanges(metadata: Record<string, unknown> | undefined): BotHidden {
  const persistence = metadata?.pluginProviderPersistence as
    | { data?: { hidden?: unknown } }
    | undefined;
  const list = persistence?.data?.hidden;
  if (!Array.isArray(list)) return [];
  return list.filter(
    (r): r is [number, number] =>
      Array.isArray(r) && r.length === 2 && r.every(Number.isSafeInteger) && r[0] < r[1],
  );
}
