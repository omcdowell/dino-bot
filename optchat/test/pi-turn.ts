/**
 * One pi turn on an OptChat profile, for the DinoBot bots plugin's turn-context contract test (its
 * test/turn-context.test.ts, which runs every engine on one profile): real Pi with this extension and a scripted model,
 * a new Pi session (as after a restart or a switch from another engine), one prompt. Writes the turn's first model
 * request (the system prompt and the messages, as text) to `out`; the model answers "Answer to: <prompt>", which the
 * extension logs, so the next engine's turn can carry it.
 *
 *   tsx test/pi-turn.ts <optchat home> <profile> <prompt> <out.json>
 *
 * Not a test file of its own (no .test.ts): the transcript tests cover pi's turns; this is pi's bench in the shared one.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAssistantMessageEventStream, type AssistantMessage, type Context } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { profilePath, saveConfig } from '../src/profiles.ts';
import { textContent } from '../src/transcript.ts';
import { isCompaction } from './compaction-call.ts';
import { emptyUsage } from '../src/usage.ts';

const [home, profile, prompt, out] = process.argv.slice(2);
if (!home || !profile || !prompt || !out) throw new Error('usage: pi-turn.ts <optchat home> <profile> <prompt> <out.json>');
process.env.OPTCHAT_HOME = home;
const dir = profilePath(profile);
// The profile may come from another engine's host (no compactor of pi's yet): the scripted model compacts.
const raw = existsSync(join(dir, 'config.json')) ? (JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as Record<string, unknown>) : {};
saveConfig(dir, { ...raw, compactor: { provider: 'fixture', model: 'fixture', thinking: 'off' } } as never);

const captured: Context[] = [];
const runtime = await ModelRuntime.create({ authPath: join(home, 'auth.json'), modelsPath: null, modelsStorePath: join(home, 'models-cache.json'), refreshOnCreate: false });
runtime.registerProvider('fixture', {
  baseUrl: 'https://invalid.local',
  apiKey: 'synthetic',
  api: 'openai-completions',
  models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
  streamSimple(model, context) {
    const compression = isCompaction(context);
    if (!compression) captured.push(structuredClone(context));
    const latest = context.messages.at(-1);
    const reply: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: compression ? 'Summary.' : `Answer to: ${textContent(latest?.content).split('</chat>').at(-1)?.trim().split('\n').at(-1)}` }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: emptyUsage(),
      stopReason: 'stop',
      timestamp: Date.now(),
    };
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      stream.push({ type: 'done', reason: 'stop', message: reply });
      stream.end();
    });
    return stream;
  },
});
const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
const loader = new DefaultResourceLoader({
  cwd: home,
  agentDir: join(home, 'agent'),
  settingsManager,
  noExtensions: true,
  noContextFiles: true,
  noSkills: true,
  noPromptTemplates: true,
  extensionFactories: [optchat],
});
await loader.reload();
const manager = SessionManager.inMemory(home);
manager.appendCustomEntry('optchat.profile', { name: profile });
const { session } = await createAgentSession({
  modelRuntime: runtime,
  model: runtime.getModel('fixture', 'fixture'),
  resourceLoader: loader,
  settingsManager,
  sessionManager: manager,
  tools: ['zoom', 'date'],
});
const errors: string[] = [];
await session.bindExtensions({ onError: error => errors.push(String(error.error)) });
await session.prompt(prompt);
await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
session.dispose();
if (errors.length) throw new Error(errors.join('\n'));
const first = captured[0];
if (!first) throw new Error('pi sent no model request');
writeFileSync(
  out,
  JSON.stringify({
    system: [first.systemPrompt ?? '', ...first.messages.filter(m => m.role === ('system' as string)).map(m => textContent((m as { content: unknown }).content as never))].filter(Boolean).join('\n\n'),
    messages: first.messages.filter(m => m.role !== ('system' as string)).map(m => ({ role: m.role, text: textContent((m as { content: unknown }).content as never) })),
  }),
);
