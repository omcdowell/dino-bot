// A pi chat's summaries on a Claude compactor: the host's Claude Code first (OPTCHAT_CLAUDE_CODE), then pi's own
// Anthropic, then the chat's own provider. Whole sessions, with fake providers and a fake host on a Unix socket.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionUIContext,
} from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { Memory } from '../src/memory.ts';
import { createProfile, loadConfig, profilePath, saveConfig } from '../src/profiles.ts';
import { emptyUsage } from '../src/usage.ts';

const agentDir = (process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), 'optchat-agent-')));
after(() => rmSync(agentDir, { recursive: true, force: true }));

const SONNET = { provider: 'anthropic', model: 'claude-sonnet-5-6', thinking: 'medium' as const };
const SOL = { provider: 'openai-codex', model: 'gpt-6.1-sol', thinking: 'low' as const };
const MESSAGES = 4;
interface Asked {
  cwd: string;
  model: string;
  thinking: string;
  system: string;
  prompt: { text: string; cache?: boolean }[];
}
type Host = (asked: Asked) => unknown;

/** Opens a pi chat on `chat` whose log has 4 long messages without a summary, and waits until every one has a line. */
async function run(o: {
  compactor: typeof SONNET | typeof SOL;
  chat?: { provider: string; model: string };
  /** The host's answers; none: no host (plain pi). 'gone': its socket is not there. */
  host?: Host | 'gone';
  /** pi's own Anthropic answers; else 503. */
  anthropicWorks?: boolean;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-cs-'));
  const calls: string[] = [];
  const asked: Asked[] = [];
  const said: { text: string; type?: string }[] = [];
  const old = { home: process.env.OPTCHAT_HOME, socket: process.env.OPTCHAT_CLAUDE_CODE };
  process.env.OPTCHAT_HOME = join(dir, 'home');
  delete process.env.OPTCHAT_CLAUDE_CODE;
  const socket = join(dir, 's.sock');
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (p: Buffer) => parts.push(p));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(parts).toString('utf8')) as Asked;
      asked.push(body);
      calls.push('claude-code');
      res.end(JSON.stringify((o.host as Host)(body)));
    });
  });
  if (typeof o.host === 'function') await new Promise<void>(r => server.listen(socket, r));
  if (o.host) process.env.OPTCHAT_CLAUDE_CODE = socket;
  try {
    createProfile('kit');
    const profile = profilePath('kit');
    saveConfig(profile, { ...loadConfig(profile), compactor: o.compactor });
    writeFileSync(join(dir, '.optchat-profile'), 'kit\n');
    const seed = new Memory(
      profile,
      async () => {
        throw new Error('not yet');
      },
      () => {},
      undefined,
      8,
      60_000,
    );
    for (let i = 0; i < MESSAGES; i++) seed.append('user', `message ${i}: ${'a long remembered line '.repeat(60)}`);
    await seed.close();

    const runtime = await ModelRuntime.create({
      authPath: join(dir, 'auth.json'),
      modelsPath: null,
      modelsStorePath: join(dir, 'models-cache.json'),
      refreshOnCreate: false,
    });
    const provider = (name: string, models: string[], works: () => boolean) =>
      runtime.registerProvider(name, {
        baseUrl: 'https://invalid.local',
        apiKey: 'synthetic',
        api: 'openai-completions',
        models: models.map(id => ({
          id,
          name: id,
          reasoning: true,
          input: ['text' as const],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200_000,
          maxTokens: 1000,
        })),
        streamSimple(model) {
          calls.push(`${model.provider}/${model.id}`);
          const ok = works();
          const stream = createAssistantMessageEventStream();
          const message: AssistantMessage = {
            role: 'assistant',
            content: ok ? [{ type: 'text', text: `line by ${model.id}` }] : [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            timestamp: Date.now(),
            stopReason: ok ? 'stop' : 'error',
            ...(ok ? {} : { errorMessage: '503 service_unavailable' }),
            usage: emptyUsage(),
          };
          stream.push(ok ? { type: 'done', reason: 'stop', message } : { type: 'error', reason: 'error', error: message });
          stream.end();
          return stream;
        },
      });
    provider('anthropic', ['claude-sonnet-5-6', 'claude-opus-5-6'], () => o.anthropicWorks === true);
    provider('openai-codex', ['gpt-6.1-sol', 'gpt-6.3-astra'], () => true);
    const chat = o.chat ?? { provider: 'openai-codex', model: 'gpt-6.3-astra' };
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
    const resourceLoader = new DefaultResourceLoader({
      cwd: dir,
      agentDir: join(dir, 'agent'),
      settingsManager,
      noExtensions: true,
      noContextFiles: true,
      noSkills: true,
      noPromptTemplates: true,
      extensionFactories: [optchat],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd: dir,
      modelRuntime: runtime,
      model: runtime.getModel(chat.provider, chat.model),
      resourceLoader,
      settingsManager,
      sessionManager: SessionManager.create(dir, join(dir, 'sessions')),
      tools: ['zoom'],
    });
    const uiContext: ExtensionUIContext = {
      ...session.extensionRunner.getUIContext(),
      setTitle: () => {},
      notify: (text, type) => {
        said.push({ text, type });
      },
    };
    await session.bindExtensions({ uiContext, mode: 'tui' });
    const lines = () => {
      try {
        return readFileSync(join(profile, 'tree', `${new Date().toISOString().slice(0, 10)}.jsonl`), 'utf8');
      } catch {
        return '';
      }
    };
    const built = () =>
      lines()
        .split('\n')
        .filter(Boolean)
        .map(l => JSON.parse(l) as { l: number; i: number; text: string })
        .sort((a, b) => a.l - b.l || a.i - b.i);
    // 4 messages: 4 lines, 2 merges, 1 merge of those (lines this short merge without a call).
    const until = Date.now() + 4_000;
    while (built().length < 7 && Date.now() < until) await new Promise(r => setTimeout(r, 20));
    const nodes = built();
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    return { calls, asked, nodes, said, dir };
  } finally {
    server.close();
    server.closeAllConnections();
    if (old.home === undefined) delete process.env.OPTCHAT_HOME;
    else process.env.OPTCHAT_HOME = old.home;
    if (old.socket === undefined) delete process.env.OPTCHAT_CLAUDE_CODE;
    else process.env.OPTCHAT_CLAUDE_CODE = old.socket;
    rmSync(dir, { recursive: true, force: true });
  }
}
type Run = Awaited<ReturnType<typeof run>>;
const inOrder = (r: Run) =>
  assert.deepEqual(
    r.nodes.map(n => [n.l, n.i]),
    [
      [0, 0],
      [0, 1],
      [0, 2],
      [0, 3],
      [1, 0],
      [1, 1],
      [2, 0],
    ],
    'every message and merge has its line',
  );
const notices = (r: Run) => r.said.filter(s => s.type === 'warning' && /claude-sonnet-5-6/.test(s.text));
const only = (r: Run, ...names: string[]) => assert.deepEqual([...new Set(r.calls)], names);
const answers: Host = a => ({ text: 'line by claude code', model: a.model, tokens: { input_tokens: 5, output_tokens: 3 }, costUsd: 0.01 });

test('a chat on openai-codex with a Sonnet compactor: Claude Code writes the summaries, pi’s Anthropic (503) is never asked', async () => {
  const r = await run({ compactor: SONNET, host: answers });
  inOrder(r);
  only(r, 'claude-code');
  assert.ok(r.nodes.filter(n => n.l === 0).every(n => n.text === 'line by claude code'));
  assert.deepEqual(notices(r), []);
  const a = r.asked[0]!;
  assert.deepEqual([a.model, a.thinking, a.cwd], ['claude-sonnet-5-6', 'medium', r.dir]);
  assert.match(a.system, /Compaction/);
  assert.match(a.prompt.at(-1)!.text, /<input>/);
});

test('a chat on Claude itself: its Sonnet summaries run on Claude Code too', async () => {
  const r = await run({
    compactor: SONNET,
    chat: { provider: 'anthropic', model: 'claude-opus-5-6' },
    host: answers,
    anthropicWorks: true,
  });
  inOrder(r);
  only(r, 'claude-code');
});

for (const [what, error] of [
  ['signed out', 'Not logged in · Please run /login'],
  ['over its limit', "You've hit your limit · resets 3pm"],
  ['without the model', 'There is an issue with the selected model (claude-sonnet-5-6)'],
] as const) {
  test(`Claude Code ${what}: pi's own Anthropic when it works, no notice`, async () => {
    const r = await run({ compactor: SONNET, host: () => ({ error }), anthropicWorks: true });
    inOrder(r);
    only(r, 'claude-code', 'anthropic/claude-sonnet-5-6');
    assert.deepEqual(notices(r), []);
  });
  test(`Claude Code ${what} and pi's Anthropic 503: the chat's provider on its light model, one notice, never stuck`, async () => {
    const r = await run({ compactor: SONNET, host: () => ({ error }) });
    inOrder(r);
    only(r, 'claude-code', 'anthropic/claude-sonnet-5-6', 'openai-codex/gpt-6.1-sol');
    assert.ok(r.nodes.filter(n => n.l === 0).every(n => n.text === 'line by gpt-6.1-sol'));
    const n = notices(r);
    assert.equal(n.length, 1);
    assert.ok(n[0]!.text.includes(error) && /503/.test(n[0]!.text) && /openai-codex\/gpt-6\.1-sol/.test(n[0]!.text), n[0]!.text);
  });
}

test('no host (plain pi), or a host without Claude Code or whose socket is gone: pi’s own Anthropic, as before', async () => {
  for (const host of [undefined, () => ({ error: 'Claude Code is not installed', missing: true }), 'gone'] as const) {
    const r = await run({ compactor: SONNET, host, anthropicWorks: true });
    inOrder(r);
    assert.deepEqual(
      r.calls.filter(c => c !== 'claude-code'),
      Array(4).fill('anthropic/claude-sonnet-5-6'),
    );
    assert.deepEqual(notices(r), []);
  }
});

test('no Claude Code and pi’s Anthropic failing: pi’s errors and retries, as before (no other model)', async () => {
  const r = await run({ compactor: SONNET, host: () => ({ error: 'Claude Code is not installed', missing: true }) });
  assert.deepEqual(r.nodes, []);
  assert.ok(!r.calls.some(c => c.startsWith('openai-codex/')));
});

test('a compactor that is not Claude never asks the host', async () => {
  const r = await run({ compactor: SOL, host: answers });
  inOrder(r);
  only(r, 'openai-codex/gpt-6.1-sol');
});
