import { clampThinkingLevel, type Api, type AssistantMessage, type Message, type Model } from '@earendil-works/pi-ai';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import { compactorPrompt } from './prompts.ts';
import { bytes, end, name, NODE, start, type Compression, type Compressor } from './memory.ts';
import { cachePayload, markedPrefix, TurnPrefix } from './cache.ts';
import { IMPORT_GUIDANCE } from './import/guidance.ts';
import { DEFAULT_SETTINGS } from './settings.ts';
import { BUILTIN_SONNET, isNewestSonnet, newestFirst, newestSonnets } from './newest-sonnet.ts';
import { CompactorError, parseFailure, retryAfterMs, type ProviderFailure } from './provider-error.ts';

export interface ModelChoice {
  provider: string;
  model: string;
  thinking: ThinkingLevel;
}
/** A level the model can't take would be sent as no level, which Sonnet 5.5 runs at high effort; Pi's own sessions clamp the same way. */
export const reasoningFor = (model: Model<Api>, level: ThinkingLevel) => {
  const thinking = clampThinkingLevel(model, level);
  return thinking === 'off' ? undefined : thinking;
};
/** A realistic summary line of exactly NODE bytes, on a topic no real chat shares so its wording can't leak into summaries. */
export { SCALE, task } from './compaction-task.ts';
import { task } from './compaction-task.ts';
import { primeFirst } from './prime.ts';

/**
 * The model is asked for 512 bytes; `accepted` is the longest line kept without a retry (the profile's summary size tolerance).
 * On Anthropic, a compaction on the last turn's provider and model sends that turn's system prompt and tools byte for byte
 * (`turn`), so it shares their cache entry. Any other compaction (another model, whose cache the turn can't share, or no
 * turn yet) sends `own`, the compaction-only prompt: no tools, cached across the compactor's own calls.
 */
export function createCompressor(
  registry: ModelRegistry,
  choice: () => ModelChoice,
  onUsage: (message: AssistantMessage) => void = () => {},
  accepted = () => DEFAULT_SETTINGS.summaryAcceptBytes,
  turn = new TurnPrefix(),
  own = () => compactorPrompt(),
): Compressor {
  const gate = primeFirst();
  // Adapters that refuse a custom fetch (Bedrock; before pi 1.11.0 Google too), by their own answer: they go without.
  const ownFetch = new Set<string>();
  const once = async (input: Compression, signal: AbortSignal, selected: ModelChoice): Promise<string> => {
    const asked = `${selected.provider}/${selected.model}`,
      model = registry.find(selected.provider, selected.model);
    if (!model) throw new CompactorError(`Compactor model unavailable: ${asked}. Use /optchat model.`, undefined, undefined, asked);
    const thinking = reasoningFor(model, selected.thinking);
    const step = task(input);
    const messages: Message[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: input.context },
          { type: 'text', text: step },
        ],
        timestamp: Date.now(),
      },
    ];
    const marked = markedPrefix(input.context);
    const anthropic = model.api === 'anthropic-messages';
    const shared = anthropic && turn.matches(model.provider, model.id),
      system = own();
    const prefix =
      anthropic && marked ? `${model.provider}/${model.id}/${thinking ?? 'off'}\n${shared ? turn.key : system}\n${marked}` : undefined;
    const tries: string[] = [];
    for (let attempt = 0; attempt < 5; attempt++) {
      const warmed = prefix ? await gate(prefix, signal) : () => {};
      // The SDKs drop a failed response's headers, and some adapters its status, so a wrapped fetch keeps them.
      const seen: ProviderFailure = {};
      const fetch: typeof globalThis.fetch = async (url, init) => {
        const response = await globalThis.fetch(url, init);
        if (!response.ok) Object.assign(seen, { status: response.status, retryAfterMs: retryAfterMs(response.headers) });
        return response;
      };
      const wrapped = !ownFetch.has(model.api);
      let reply: AssistantMessage;
      try {
        const stream = registry.streamSimple(
          model,
          { systemPrompt: system, messages },
          {
            reasoning: thinking,
            signal,
            cacheRetention: 'short',
            ...(wrapped ? { fetch } : {}),
            onPayload: payload => {
              if (!anthropic) return payload;
              if (shared) turn.apply(model.provider, model.id, payload);
              return cachePayload(payload);
            },
          },
        );
        // The cache entry is usable once the model starts answering.
        for await (const event of stream)
          if (event.type !== 'start') {
            warmed(event.type !== 'error');
            break;
          }
        reply = await stream.result();
      } finally {
        warmed(false);
      }
      // Refused before anything was sent, so this is not one of the tries.
      if (wrapped && reply.stopReason === 'error' && /^Custom fetch is not supported\b/.test(reply.errorMessage ?? '')) {
        ownFetch.add(model.api);
        attempt--;
        continue;
      }
      onUsage(reply);
      if (reply.stopReason === 'error' || reply.stopReason === 'aborted') {
        const message = reply.errorMessage ?? `Compactor ${reply.stopReason}`,
          parsed = parseFailure(message);
        throw new CompactorError(message, seen.status ?? parsed.status, seen.retryAfterMs ?? parsed.retryAfterMs, asked);
      }
      const line = reply.content
        .filter(c => c.type === 'text')
        .map(c => c.text)
        .join('')
        .trim()
        .replace(/^\d+\+\d+\|\s*/, '');
      // The turn's tools are sent but never meant to be called; a call that only calls one is tried again.
      if (!line && reply.content.some(c => c.type === 'toolCall')) continue;
      if (!line) throw new Error('Compactor returned no text.');
      tries.push(line);
      // A merge of two short lines can come back nearly as big as both, so a line must also shrink what it replaces.
      if (bytes(line) <= accepted() && bytes(line) < bytes(input.source)) break;
      messages.push(reply);
      const cut = Buffer.from(line)
        .subarray(0, NODE)
        .toString('utf8')
        .replace(/\uFFFD$/, '');
      messages.push({
        role: 'user',
        content: `Too long: your line is ${bytes(line)} bytes, over the ${NODE}-byte limit. Write the whole line again for the same <input>, cutting just enough of the least valuable items to fit before this cut:\n${cut}| ← LIMIT`,
        timestamp: Date.now(),
      });
    }
    if (!tries.length) throw new Error('Compactor called tools instead of writing the line.');
    return tries.reduce((a, b) => (bytes(a) <= bytes(b) ? a : b));
  };
  const newest = newestFirst();
  return (input, signal) => {
    const selected = choice();
    if (!isNewestSonnet(selected)) return once(input, signal, selected);
    // "The newest Sonnet": the newest this pi lists, and the one before it when that is refused.
    const listed = newestSonnets(registry.getAll().filter(m => m.provider === selected.provider));
    return newest(listed.length ? listed.slice(0, 3) : [BUILTIN_SONNET], model => once(input, signal, { ...selected, model }));
  };
}
