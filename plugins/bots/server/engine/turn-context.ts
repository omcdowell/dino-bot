/**
 * The turn context under the engine contract: what every engine's turn is given besides the tools.
 *   (a) the memory's view (<chat>…</chat>), after its pending summaries or, past the wait, with the newest lines
 *       unsummarised,
 *   (b) the standing instructions (the system prompt; `_meta` or `<instructions>` where the engine has no slot),
 *   (c) the previous exchange: the last turn's requests and final answer in full, when that turn completed,
 *   (d) the new message, images and files named by path.
 *
 * Built in one place, pi-optchat's turn-context.ts (the package API: pi's own turns use it too), from the memory
 * alone, never from an engine's transcript: the same after a restart of the host, a new engine session and a switch
 * from one engine to another. The engines only deliver it, each in its own form: one prompt of text blocks
 * (turnBlocks: an ACP agent), the view and exchange as one text (contextText: a new Claude Code session's first prompt),
 * history messages (turnMessages: Claude Code's turn-end compaction). caps.turnContext names the form;
 * test/turn-context.test.ts holds every engine in shared/engines.ts to it.
 */
export {
  contextText,
  messageText,
  partsText,
  previousExchange,
  previousExchangeText,
  settledExchange,
  standingInstructions,
  turnBlocks,
  turnContext,
  turnMessages,
  turnView,
  uploadedFileText,
  type MessageContent,
  type PreviousExchange,
  type TurnContext,
  type TurnContextSettings,
} from "pi-optchat/api";

import type { TurnContext } from "pi-optchat/api";

/** What an engine asks the memory side for before a turn: the context without the message, which it has itself. */
export type TurnContextSource = Omit<TurnContext, "message">;
