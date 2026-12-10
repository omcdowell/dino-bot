/**
 * The engine contract's capabilities (server/engine/contract.ts re-exports this). Here in shared/ because the engine
 * table (shared/engines.ts) states each engine's, and the app reads the table: a shared module may not import from
 * server/ (Paseo's plugin compiler refuses it).
 */
/**
 * What an engine can do. The memory side reads these and never guesses; a capability an engine lacks is stated, never
 * faked. A value added later is not a breaking change: an unknown value is treated as the weakest one.
 */
export interface EngineCaps {
  /**
   * How the memory's view takes the place of the engine's own history:
   *   replace        the host gives the whole context for every model request (pi's context hook);
   *   compact        the engine asks the host for the view when a turn ends and keeps only that (Claude Code mods);
   *   fresh-session  a new engine session per turn, the view first in its prompt (ACP agents, Codex threads);
   *   none           the engine keeps its own history (OptChat cannot run on it).
   */
  context: "replace" | "compact" | "fresh-session" | "none";
  /**
   * How a turn is given the turn context (server/engine/turn-context.ts: the view, the standing instructions, the
   * previous exchange, the message), which the memory side builds from the memory for every engine:
   *   messages  the previous exchange as history messages (the requests, then the answer as the model's own) after
   *             the view: pi's context hook, Claude Code's turn-end compaction (a new session's first prompt as text);
   *   text      all of it as one prompt of text blocks (turnBlocks): an engine with a fresh session per turn;
   *   none      not given: OptChat cannot run on it.
   * Required: an engine cannot leave it out, and test/turn-context.test.ts fails for an engine in shared/engines.ts that
   * it does not run.
   */
  turnContext: "messages" | "text" | "none";
  /** Who sets the system prompt: the host each turn, the host once per session, or only the engine's own rules files. */
  systemPrompt: "turn" | "session" | "engine";
  /** How the engine says it took a message: by the message's id, or only by its text (a typed terminal). */
  ack: "id" | "text";
  /** A message sent while a turn runs: joins that turn, or waits and runs as the next one. */
  steer: "into-turn" | "next-turn";
  /** Images in a message: as content blocks, as a file path named in the text, or not at all. */
  images: "block" | "path" | "none";
  /**
   * Cache marks on the view: the host places them (a payload hook), only an API proxy in front can, the model
   * provider caches by itself, or none.
   */
  cacheMarks: "host" | "proxy" | "provider" | "none";
  /** One-shot completions on the engine's own login (compaction summaries): `complete` exists. */
  complete: boolean;
  /** How the memory's tools (zoom, search_memory, date) reach the model. */
  hostTools: "native" | "mcp" | "none";
  /** Tool permissions: asked through this contract, shown only in the engine's own interface, or never asked. */
  permissions: "ask" | "own-ui" | "none";
  /** The engine's session, a running turn included, outlives a restart of the host. */
  survivesRestart: boolean;
  thinking: boolean;
  /** A tool's output while it runs. */
  toolProgress: boolean;
  /** Sub-agents' steps are reported as events, or only their result. */
  subagents: "events" | "result";
  usage: { tokens: boolean; cost: boolean; rateLimits: boolean };
  /** The model and effort can change between turns (configure). */
  configure: boolean;
}
