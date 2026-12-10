/**
 * The previous exchange, from the memory's log: the one source every engine's turn takes it from (pi through
 * transcript.ts, Claude Code and Antigravity through the bots plugin's engine/turn-context.ts).
 *
 * The prompt promises it (prompts.ts CONTINUITY): after </chat>, the immediately preceding completed exchange, its
 * requests and final answer in full. It is read from the log, not from an engine's own transcript, so it is the same
 * after a restart of the host, after a new engine session, and after a switch from one engine to another: the log is
 * the only record every engine writes. No pi import here (api.ts re-exports it to hosts without pi's packages).
 */
import { bytes, tag, type Kind } from './memory.ts';

type LogEntry = { kind: Kind | string; text: string };

export interface PreviousExchange {
  /** What the person (or another bot, by DM) asked, oldest first, as logged. */
  requests: string[];
  /** The final answer, as logged (several reply blocks in a row, with nothing between them, are one answer). */
  answer: string;
}

const room = (e: LogEntry) => e.kind === 'user' && tag(e as { kind: Kind; text: string }).startsWith('room:');

/**
 * The last turn of `log` when it completed: its final answer (the trailing reply entries; room talk handed over after
 * them is skipped, it is in the view) and the requests it answered (the messages since the turn before it ended with a
 * reply). None when the last turn ended on a tool, an error or no answer at all, and none when requests and answer are
 * over `limit` bytes together (a big paste: the summaries and zoom cover it). Never an older exchange instead.
 */
export function previousExchange(log: readonly LogEntry[], limit: number): PreviousExchange | null {
  if (!(limit > 0)) return null;
  let last = log.length - 1;
  while (last >= 0 && room(log[last]!)) last--;
  if (log[last]?.kind !== 'talk') return null;
  const answers: string[] = [];
  let i = last;
  for (; i >= 0 && log[i]!.kind === 'talk'; i--) if (log[i]!.text.trim()) answers.unshift(log[i]!.text.trim());
  if (!answers.length) return null;
  const requests: string[] = [];
  for (; i >= 0; i--) {
    const e = log[i]!;
    // The turn before ended here: its reply, then this turn's first message.
    if (e.kind === 'talk' && log[i + 1]?.kind === 'user') break;
    if (e.kind === 'user' && !room(e) && e.text.trim()) requests.unshift(e.text);
  }
  if (!requests.length) return null;
  const answer = answers.join('\n\n');
  return bytes(requests.join('') + answer) <= limit ? { requests, answer } : null;
}

/** The exchange as text after the view, for an engine that takes the turn as one text (each request, then the answer). */
export function previousExchangeText(ex: PreviousExchange): string {
  return ['<previous_exchange>', ...ex.requests.map(r => `<request>\n${r}\n</request>`), `<answer>\n${ex.answer}\n</answer>`, '</previous_exchange>'].join('\n');
}
