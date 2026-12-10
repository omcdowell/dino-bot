import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { getCurrentSystemMessage, type SystemMessage, type UserMessage } from '@earendil-works/pi-ai';
import { CAP, cap } from './memory.ts';
import { textContent } from './run-log.ts';
export { logMessage, RunLog, textContent } from './run-log.ts';
import { record } from './cache.ts';
import { DEFAULT_SETTINGS } from './settings.ts';
import { previousExchange as loggedExchange } from './previous-exchange.ts';

export const RUN_BOUNDARY = 'optchat.run';
/** Subagent reports written by upstream pi-optchat; old sessions may still hold them. */
export const REPORT_TYPE = 'optchat-report';

/** What the user typed, as Pi's input event (and so the inbox) saw it: no image placeholders, and without the
 * `[Image …]` notes Pi appends after the text when it resizes, converts or omits an attached image. */
export function typedText(content: unknown) {
  const text = textContent(content, false);
  return { text, bare: text.replace(/\n\n\[Image[ :][^\n]*\](?:\n\[Image[ :][^\n]*\])*$/, '') };
}
/** Reports reach the model, memory and the previous-exchange replay exactly as the user messages they used to be. */
export function asUser(message: AgentMessage): AgentMessage {
  if (message.role !== 'custom' || message.customType !== REPORT_TYPE) return message;
  return { role: 'user', content: textContent(message.content), timestamp: message.timestamp };
}
export function boundedMessage(message: AgentMessage): AgentMessage {
  if (message.role !== 'toolResult') return message;
  const text = message.content
    .filter(c => c.type === 'text')
    .map(c => c.text)
    .join('\n');
  if (text.length <= CAP) return message;
  return { ...message, content: [{ type: 'text', text: cap(text) }, ...message.content.filter(c => c.type === 'image')] };
}
/** The caller supplies a single settled run, including any steering after text-only replies. */
function completedExchange(history: readonly AgentMessage[]) {
  const last = history.findLastIndex(m => m.role === 'user' || m.role === 'assistant');
  const answer = history[last];
  if (answer?.role !== 'assistant' || answer.stopReason !== 'stop' || answer.content.some(block => block.type === 'toolCall')) return [];
  const content = answer.content.flatMap(block => (block.type === 'text' ? [{ type: 'text' as const, text: block.text }] : []));
  if (!content.some(block => block.text.trim())) return [];
  const requests: UserMessage[] = [];
  for (const message of history.slice(0, last)) {
    if (message.role === 'user') requests.push({ ...message, content: textContent(message.content) });
  }
  if (!requests.length) return [];
  return [...requests, { ...answer, content }];
}

/** Default limit in bytes of text (16 KB, ~4,000 tokens). Most exchanges are 1-7 KB; a larger one, usually a big paste, is
 * left out entirely and the model falls back to its summaries in the memory view, zooming for the full text if it needs it. */
export const PREVIOUS_EXCHANGE = DEFAULT_SETTINGS.previousExchangeKB * 1000;

/**
 * The previous exchange a turn is given, as pi messages. What it says comes from the memory's log
 * (previous-exchange.ts), as for every other engine, so it is right after a switch from another engine and after a
 * new session, where this branch knows nothing of the turns since. The answer stays the session's own message (its
 * model and provider, so pi replays it as that model's) when this branch's latest run gave that same answer; otherwise
 * it is a plain text message from the memory, which pi sends to any model as text.
 */
export function previousMessages(log: readonly { kind: string; text: string }[], branch: readonly SessionEntry[], limit: number): AgentMessage[] {
  const ex = loggedExchange(log, limit);
  if (!ex) return [];
  const requests: UserMessage[] = ex.requests.map(text => ({ role: 'user', content: text, timestamp: 0 }));
  const own = latestExchange(branch).at(-1);
  const same =
    own?.role === 'assistant' &&
    own.content
      .flatMap(block => (block.type === 'text' && block.text.trim() ? [block.text.trim()] : []))
      .join('\n\n') === ex.answer;
  const answer: AgentMessage = same ? own : memoryAnswer(ex.answer);
  return [...requests, answer];
}

/** An answer read from the memory: from no model pi knows, so every model gets it as plain text. */
function memoryAnswer(text: string): AgentMessage {
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'optchat-memory' as never,
    provider: 'optchat-memory' as never,
    model: 'optchat-memory',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: zero },
    stopReason: 'stop',
    timestamp: 0,
  };
}

/**
 * The latest successful run on this branch, skipping failed and unfinished runs; none if it is over `limit` bytes.
 * Only the session's own record: a turn is given previousMessages (the memory's log), which keeps this one's answer
 * message when it is the same answer.
 */
export function previousExchange(branch: readonly SessionEntry[], limit = PREVIOUS_EXCHANGE) {
  const exchange = latestExchange(branch);
  const bytes = exchange.reduce((sum, message) => sum + Buffer.byteLength(textContent(message.content)), 0);
  return bytes <= limit ? exchange : [];
}

function latestExchange(branch: readonly SessionEntry[]) {
  let end = -1;
  let legacyEnd = branch.length;
  const messages = (entries: readonly SessionEntry[]) =>
    entries.flatMap(entry =>
      entry.type === 'message'
        ? [asUser(entry.message)]
        : entry.type === 'custom_message' && entry.customType === REPORT_TYPE
          ? [
              asUser({
                role: 'custom',
                customType: entry.customType,
                content: entry.content,
                display: entry.display,
                timestamp: Date.parse(entry.timestamp),
              }),
            ]
          : [],
    );
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type !== 'custom' || entry.customType !== RUN_BOUNDARY || !record(entry.data)) continue;
    legacyEnd = i;
    if (entry.data.state === 'end') end = i;
    else if (entry.data.state === 'start') {
      if (end >= 0) {
        const exchange = completedExchange(messages(branch.slice(i + 1, end)));
        if (exchange.length) return exchange;
      }
      end = -1;
    }
  }
  // Older sessions have no run markers. Recover a successful exchange best-effort;
  // text-only steering boundaries cannot be reconstructed for those old runs.
  const legacy = messages(branch.slice(0, legacyEnd));
  let boundary = 0;
  let latest: ReturnType<typeof completedExchange> = [];
  for (let i = 0; i < legacy.length; i++) {
    const message = legacy[i];
    if (message.role !== 'assistant' || message.stopReason === 'toolUse') continue;
    const exchange = completedExchange(legacy.slice(boundary, i + 1));
    if (exchange.length) latest = exchange;
    boundary = i + 1;
  }
  return latest;
}

/** Keep one completed exchange plus the current run; all other history comes from the view. */
export function buildContext(
  canonical: AgentMessage[],
  run: AgentMessage[],
  view: string,
  prompt: string,
  previous: readonly AgentMessage[] = [],
): AgentMessage[] {
  const system = getCurrentSystemMessage(canonical);
  const head: SystemMessage = { role: 'system', content: prompt, toolsAdded: system?.toolsAdded, timestamp: 0 };
  if (!run.some(m => m.role === 'user')) throw new Error('OptChat has no current user message; refusing to send historical context.');
  let injected = false;
  const messages = [...previous, ...run]
    .filter(m => m.role !== 'system')
    .map(message => {
      if (message.role !== 'user' || injected) return message;
      injected = true;
      return {
        ...message,
        content: [
          { type: 'text' as const, text: view },
          ...(typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content),
        ],
      };
    });
  return [head, ...messages];
}
