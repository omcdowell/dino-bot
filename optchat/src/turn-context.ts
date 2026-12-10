/**
 * The turn context: everything a turn is given besides the tools, built once here for every engine.
 *   (a) the memory's view, framed <chat>…</chat>, after its pending summaries (turnView: wait, else the view as it
 *       is, its newest lines unsummarised),
 *   (b) the standing instructions: OptChat's rules, the host's section, the profile's AGENTS.md (promptParts),
 *   (c) the previous exchange from the memory's log (previous-exchange.ts),
 *   (d) the new message, as text: images kept in the profile and named by path, uploaded files by their lines
 *       (messageText).
 * pi's controller and the DinoBot bots plugin's engines (Claude Code's memory host and view mod, the ACP session under
 * Antigravity) all build it here; each delivers it in its own form (turnBlocks: one prompt of text blocks;
 * turnMessages: history messages; pi: its own message objects, transcript.ts). Everything comes from the memory, never
 * from an engine's transcript, so it holds across restarts, new sessions and engine switches.
 * No pi import here: api.ts re-exports it to hosts without pi's packages.
 */
import type { Memory } from './memory.ts';
import { previousExchange, previousExchangeText, type PreviousExchange } from './previous-exchange.ts';
import { imageLine, keepImage } from './run-log.ts';
import { promptParts } from './turn.ts';

export type { PreviousExchange };

export interface TurnContext {
  /** (b) The standing instructions as one text (the system prompt's OptChat part). */
  instructions: string;
  /** (a) The memory's view, framed (<chat>…</chat>). */
  view: string;
  /** Whether the view waited for its summaries; false: the newest lines are in it unsummarised. */
  settled: boolean;
  /** (c) The previous exchange, or null (setting off, the last turn did not complete, or over the size limit). */
  previous: PreviousExchange | null;
  /** (d) The new message as the model gets it ("" when the engine sends the message itself). */
  message: string;
}

/** The profile settings the turn context obeys (settings.ts). */
export interface TurnContextSettings {
  previousExchange: boolean;
  previousExchangeKB: number;
}

/**
 * (a) The view for a turn: after the pending summaries. When they do not settle within `waitMs` (default: no limit),
 * the view as it is, `settled: false`; `waitMs` 0: the view as it is now. An abort of `signal` is thrown, never
 * turned into a stale view.
 */
export async function turnView(memory: Pick<Memory, 'settle' | 'render' | 'pending'>, opts: { waitMs?: number; signal?: AbortSignal } = {}): Promise<{ view: string; settled: boolean }> {
  if (opts.waitMs === 0) return { view: memory.render(), settled: !memory.pending };
  const ac = new AbortController();
  let late = false;
  const timer = opts.waitMs !== undefined && Number.isFinite(opts.waitMs) ? setTimeout(() => ((late = true), ac.abort()), Math.max(0, opts.waitMs)) : null;
  const stop = () => ac.abort();
  opts.signal?.addEventListener('abort', stop);
  let settled = true;
  try {
    if (opts.signal?.aborted) throw new Error('aborted');
    await memory.settle(ac.signal);
  } catch (error) {
    if (!late || opts.signal?.aborted) throw error;
    settled = false;
  } finally {
    if (timer) clearTimeout(timer);
    opts.signal?.removeEventListener('abort', stop);
  }
  return { view: memory.render(), settled };
}

/**
 * (b) The standing instructions as one text: OptChat's rules, the host's skills list (if it lists them itself), the
 * host's section, the profile's AGENTS.md last (it changes most often). pi composes its system prompt from the same
 * parts (promptParts) in its own sections.
 */
export function standingInstructions(
  dir: string,
  memory: Memory,
  settings: TurnContextSettings,
  env: NodeJS.ProcessEnv = process.env,
  opts: { compactions?: boolean; skills?: string } = {},
): string {
  const p = promptParts(dir, memory, settings.previousExchange, env, opts.compactions ?? false);
  return [p.custom, opts.skills ?? '', p.bot, p.instructions.trim()].filter(Boolean).join('\n\n');
}

/** (c) The previous exchange as the profile's settings say. */
export function settledExchange(log: readonly { kind: string; text: string }[], settings: TurnContextSettings): PreviousExchange | null {
  return settings.previousExchange ? previousExchange(log, settings.previousExchangeKB * 1000) : null;
}

/** A message's content as a host receives it (Paseo's prompt content, pi's user content). */
export type MessageContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'uploaded_file'; fileName: string; path: string; mimeType: string; size: number; durationMs?: number }
  | { type: string; text?: unknown };

/**
 * A file the person sent (saved on the host by the daemon), named as Paseo names it for pi (protocol
 * uploaded-file-text.ts renderUploadedFileText; keep the lines the same): the daemon reads them back as file chips.
 */
export function uploadedFileText(f: { fileName: string; path: string; mimeType: string; size: number; durationMs?: number }): string {
  const lines = [`Uploaded file: ${f.fileName}`, `Path: ${f.path}`, `MIME: ${f.mimeType}`, `Size: ${f.size} bytes`];
  if (typeof f.durationMs === 'number') lines.push(`Duration: ${Math.round(f.durationMs) / 1000} s`);
  return lines.join('\n');
}

/**
 * (d) A message as text: each image kept in `imagesDir` (by content) and named by its image line, as memory logs it;
 * an uploaded file (a video too: models cannot watch video) by its lines; a text attachment as its text.
 */
export function messageText(content: readonly MessageContent[], imagesDir: string): string {
  const parts: string[] = [];
  for (const c of content) {
    if (c.type === 'text' && typeof c.text === 'string') parts.push(c.text);
    else if (c.type === 'image' && 'data' in c) parts.push(imageLine(keepImage(imagesDir, c.data, c.mimeType)));
    else if (c.type === 'uploaded_file' && 'fileName' in c) parts.push(uploadedFileText(c));
    else if (typeof (c as { text?: unknown }).text === 'string') parts.push((c as { text: string }).text);
  }
  return parts.join('\n').trim();
}

/** An engine message's parts as text: its text, and each file by path. */
export function partsText(parts: readonly ({ type: 'text'; text: string } | { type: 'file'; path: string } | { type: string })[]): string {
  return parts
    .map(p => (p.type === 'text' ? (p as { text: string }).text : p.type === 'file' ? `[file: ${(p as { path: string }).path}]` : ''))
    .filter(Boolean)
    .join('\n');
}

/** The whole turn context. `message` is the new message's text ("" when the engine sends it itself). */
export async function turnContext(src: {
  memory: Memory;
  dir: string;
  settings: TurnContextSettings;
  env?: NodeJS.ProcessEnv;
  compactions?: boolean;
  skills?: string;
  waitMs?: number;
  signal?: AbortSignal;
  message?: string;
}): Promise<TurnContext> {
  const { view, settled } = await turnView(src.memory, { waitMs: src.waitMs, signal: src.signal });
  return {
    instructions: standingInstructions(src.dir, src.memory, src.settings, src.env, { compactions: src.compactions, skills: src.skills }),
    view,
    settled,
    previous: settledExchange(src.memory.root, src.settings),
    message: src.message ?? '',
  };
}

/**
 * The turn as one prompt of text blocks, in order: the instructions (only when the engine has no system prompt slot:
 * `<instructions>…</instructions>`), the view and the previous exchange, the message. Every block but the last ends in
 * a blank line, so an agent that joins them as they are never runs two together.
 */
export function turnBlocks(ctx: TurnContext, opts: { instructions: boolean }): string[] {
  const blocks = [
    opts.instructions && ctx.instructions ? `<instructions>\n${ctx.instructions}\n</instructions>` : '',
    contextText(ctx),
    ctx.message,
  ].filter(Boolean);
  return blocks.map((b, k) => (k < blocks.length - 1 ? `${b}\n\n` : b));
}

/** The view, then the previous exchange tagged (<previous_exchange>…): what goes before the message. */
export function contextText(ctx: Pick<TurnContext, 'view' | 'previous'>): string {
  if (!ctx.view) return ctx.previous ? previousExchangeText(ctx.previous) : '';
  return ctx.previous ? `${ctx.view}\n\n${previousExchangeText(ctx.previous)}` : ctx.view;
}

/**
 * The turn as history messages in front of the new message: the view with the previous requests after it, then the
 * previous answer as the model's own; or the view alone.
 */
export function turnMessages(ctx: Pick<TurnContext, 'view' | 'previous'>): Array<{ role: 'user' | 'assistant'; text: string }> {
  return ctx.previous
    ? [
        { role: 'user', text: `${ctx.view}\n\n${ctx.previous.requests.join('\n\n')}` },
        { role: 'assistant', text: ctx.previous.answer },
      ]
    : [{ role: 'user', text: ctx.view }];
}
