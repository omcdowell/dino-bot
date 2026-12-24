import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream, type AssistantMessage, type Context, type UserMessage } from '@earendil-works/pi-ai';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionUIContext,
} from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { createProfile, loadConfig, profilePath, saveConfig } from '../src/profiles.ts';
import { buildContext, PREVIOUS_EXCHANGE, previousExchange, RUN_BOUNDARY, textContent, typedText } from '../src/transcript.ts';
import { isCompaction } from './compaction-call.ts';
import { emptyUsage } from '../src/usage.ts';

const user = (content: UserMessage['content']): UserMessage => ({ role: 'user', content, timestamp: 1 });
const answer = (text: string, stopReason: AssistantMessage['stopReason'] = 'stop'): AssistantMessage => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  timestamp: 2,
  stopReason,
  api: 'openai-completions',
  provider: 'fixture',
  model: 'fixture',
  usage: emptyUsage(),
});
function appendRun(manager: SessionManager, messages: Parameters<SessionManager['appendMessage']>[0][], settled = true) {
  manager.appendCustomEntry(RUN_BOUNDARY, { state: 'start' });
  for (const message of messages) manager.appendMessage(message);
  if (settled) manager.appendCustomEntry(RUN_BOUNDARY, { state: 'end' });
}

test('retain the exact last answer and its requests, excluding prior working context', () => {
  const first = user('Compare the options.');
  const steering = user([
    { type: 'text', text: 'Focus on option two.' },
    { type: 'image', data: 'image-bytes', mimeType: 'image/png' },
  ]);
  const finalText = 'Second option: preserve original wording.\n' + 'Detailed explanation. '.repeat(70);
  const final = answer(finalText);
  final.content.unshift({ type: 'thinking', thinking: 'OLD PRIVATE REASONING' });
  const toolResult: AgentMessage = {
    role: 'toolResult',
    toolCallId: 'read',
    toolName: 'read',
    content: [{ type: 'text', text: 'OLD TOOL OUTPUT' }],
    isError: false,
    timestamp: 1,
  };
  const history = [user('Older question'), answer('Older answer'), first, answer('Checking.', 'toolUse'), toolResult, steering, final];
  const manager = SessionManager.inMemory();
  appendRun(manager, history.slice(0, 2));
  appendRun(manager, history.slice(2));
  const previous = previousExchange(manager.getBranch());
  assert.deepEqual(
    previous.map(m => textContent(m.content)),
    [
      first.content,
      'Focus on option two.\n[image attachment: available in Pi session; text memory does not preserve image bytes]',
      finalText,
    ],
  );
  const current = user('Why is that?');
  const thinking = answer('Working on the follow-up.');
  thinking.content.unshift({ type: 'thinking', thinking: 'CURRENT REASONING' });
  const context = buildContext([...history, current, thinking], [current, thinking], '<chat>\nsummary\n</chat>', 'instructions', previous);
  assert.deepEqual(
    context.map(m => m.role),
    ['system', 'user', 'user', 'assistant', 'user', 'assistant'],
  );
  assert.ok(context[3].role === 'assistant');
  assert.equal(textContent(context[3].content), finalText);
  assert.equal(context.at(-1), thinking);
  assert.ok(context[1].role === 'user');
  assert.match(textContent(context[1].content), /^<chat>\nsummary\n<\/chat>/);
  assert.doesNotMatch(JSON.stringify(context), /OLD PRIVATE REASONING|OLD TOOL OUTPUT|Older question|Older answer|image-bytes/);
  assert.throws(() => buildContext(history, [], 'view', 'prompt', previous), /no current user message/);
  assert.equal(final.content[0].type, 'thinking', 'the saved transcript must not be mutated');
});

test('unsuccessful or unsettled runs preserve the earlier completed exchange', () => {
  const completed = [user('Earlier'), answer('Earlier answer')];
  for (const reason of ['error', 'aborted', 'length', 'toolUse'] as const) {
    const manager = SessionManager.inMemory();
    appendRun(manager, completed);
    appendRun(manager, [user('New task'), answer('Partial', reason)]);
    assert.deepEqual(previousExchange(manager.getBranch()), completed);
  }
  const manager = SessionManager.inMemory();
  appendRun(manager, completed);
  appendRun(manager, [user('Unanswered')], false);
  assert.deepEqual(previousExchange(manager.getBranch()), completed);
  manager.appendMessage(answer('Text-only response before a crash or pending steering'));
  assert.deepEqual(previousExchange(manager.getBranch()), completed);
  const orphan = SessionManager.inMemory();
  appendRun(orphan, [answer('Unpaired answer')]);
  assert.deepEqual(previousExchange(orphan.getBranch()), []);
  assert.deepEqual(previousExchange([]), []);
});

test('a previous exchange up to the size limit is replayed in full', () => {
  const manager = SessionManager.inMemory();
  const request = 'x'.repeat(PREVIOUS_EXCHANGE / 2),
    reply = 'y'.repeat(PREVIOUS_EXCHANGE / 2);
  appendRun(manager, [user(request), answer(reply)]);
  assert.deepEqual(
    previousExchange(manager.getBranch()).map(m => textContent(m.content)),
    [request, reply],
  );
});

test('an oversized previous exchange is left out entirely, not swapped for an older one', () => {
  const manager = SessionManager.inMemory();
  appendRun(manager, [user('Earlier'), answer('Earlier answer')]);
  appendRun(manager, [user('Paste: ' + 'x'.repeat(PREVIOUS_EXCHANGE)), answer('Done.')]);
  assert.deepEqual(previousExchange(manager.getBranch()), []);
});

test('legacy sessions recover the last successful exchange before run markers were available', () => {
  const manager = SessionManager.inMemory();
  const completed = [user('Earlier'), answer('Earlier answer')];
  for (const message of [...completed, user('Failed task'), answer('Partial', 'error')]) manager.appendMessage(message);
  assert.deepEqual(previousExchange(manager.getBranch()), completed);
  appendRun(manager, [user('Unanswered')], false);
  assert.deepEqual(previousExchange(manager.getBranch()), completed);
});

test('real Pi lifecycle retains one exchange across tool calls and resume, without replaying it into memory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-context-'));
  const oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  const captured: Context[] = [];
  const errors: string[] = [];
  let notifySteeringStarted!: () => void;
  let releaseSteering!: () => void;
  const steeringStarted = new Promise<void>(resolve => {
    notifySteeringStarted = resolve;
  });
  const steeringRelease = new Promise<void>(resolve => {
    releaseSteering = resolve;
  });
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  try {
    createProfile('fixture');
    const config = loadConfig(profilePath('fixture'));
    saveConfig(profilePath('fixture'), { ...config, compactor: { provider: 'fixture', model: 'fixture', thinking: 'off' } });
    const runtime = await ModelRuntime.create({
      authPath: join(dir, 'auth.json'),
      modelsPath: null,
      modelsStorePath: join(dir, 'models-cache.json'),
      refreshOnCreate: false,
    });
    runtime.registerProvider('fixture', {
      baseUrl: 'https://invalid.local',
      apiKey: 'synthetic',
      api: 'openai-completions',
      models: [
        {
          id: 'fixture',
          name: 'Fixture',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100000,
          maxTokens: 1000,
        },
      ],
      streamSimple(model, context) {
        const compression = isCompaction(context);
        const snapshot = structuredClone(context);
        snapshot.messages = snapshot.messages.filter(m => m.role !== 'system');
        if (!compression) captured.push(snapshot);
        const latest = context.messages.at(-1);
        const text = textContent(latest?.content);
        const reply = answer(
          compression
            ? 'Summary of fixture exchanges.'
            : latest?.role === 'toolResult'
              ? 'Because Append preserves existing summaries.'
              : `Answer to: ${text.split('</chat>').at(-1)?.trim()}`,
        );
        reply.api = model.api;
        reply.provider = model.provider;
        reply.model = model.id;
        if (text === 'Why is that?') {
          reply.stopReason = 'toolUse';
          reply.content = [{ type: 'toolCall', id: 'zoom-1', name: 'zoom', arguments: { id: 0, n: 1 } }];
        }
        const stream = createAssistantMessageEventStream();
        void (async () => {
          if (text === 'Task with constraints.') {
            stream.push({ type: 'start', partial: reply });
            notifySteeringStarted();
            await steeringRelease;
          }
          if (text === 'Fail now.') {
            reply.stopReason = 'error';
            reply.errorMessage = 'Synthetic failure';
            stream.push({ type: 'error', reason: 'error', error: reply });
          } else stream.push({ type: 'done', reason: reply.stopReason === 'toolUse' ? 'toolUse' : 'stop', message: reply });
          stream.end();
        })();
        return stream;
      },
    });
    const open = async (manager: SessionManager) => {
      const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
      const loader = new DefaultResourceLoader({
        cwd: dir,
        agentDir: join(dir, 'agent'),
        settingsManager,
        noExtensions: true,
        noContextFiles: true,
        noSkills: true,
        noPromptTemplates: true,
        extensionFactories: [optchat],
      });
      await loader.reload();
      const created = await createAgentSession({
        modelRuntime: runtime,
        model: runtime.getModel('fixture', 'fixture'),
        resourceLoader: loader,
        settingsManager,
        sessionManager: manager,
        tools: ['zoom', 'date'],
      });
      session = created.session;
      await session.bindExtensions({ onError: error => errors.push(error.error) });
      return session;
    };
    const close = async () => {
      if (!session) return;
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      session.dispose();
      session = undefined;
    };
    const manager = SessionManager.create(dir, join(dir, 'sessions'));
    manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    let active = await open(manager);
    await active.prompt('Should I append?');
    assert.equal(captured[0].messages.length, 1);
    const firstAnswer = active.getLastAssistantText();
    await active.prompt('Why is that?');
    const followUp = captured[1].messages;
    assert.deepEqual(
      followUp.map(m => m.role),
      ['user', 'assistant', 'user'],
    );
    assert.equal(textContent(followUp[1].content), firstAnswer);
    assert.deepEqual(captured[2].messages.slice(0, 3), followUp, 'previous exchange must stay frozen during tools');
    assert.ok(captured[2].messages.some(m => m.role === 'toolResult'));
    await active.prompt('Okay.');
    assert.deepEqual(
      captured[3].messages.map(m => m.role),
      ['user', 'assistant', 'user'],
    );
    assert.equal(textContent(captured[3].messages[1].content), 'Because Append preserves existing summaries.');
    assert.ok(!captured[3].messages.some(m => m.role === 'toolResult'));
    const saved = manager.getSessionFile();
    assert.ok(saved);
    await close();
    active = await open(SessionManager.open(saved));
    await active.prompt('Explain that answer.');
    assert.equal(textContent(captured[4].messages[1].content), 'Answer to: Okay.');
    const steered = active.prompt('Task with constraints.');
    await steeringStarted;
    await active.steer('Also include tests.');
    releaseSteering();
    await steered;
    await close();
    active = await open(SessionManager.open(saved));
    await active.prompt('Check constraints.');
    const afterSteering = captured.at(-1)!.messages;
    assert.deepEqual(
      afterSteering.map(m => m.role),
      ['user', 'assistant', 'user'],
    );
    // The exchange comes from the memory's log, the same for every engine: a steer that came after a reply in the
    // log starts the exchange (the log keeps no run boundaries; the earlier request and its reply are in the view).
    assert.ok(textContent(afterSteering[0].content).endsWith('Also include tests.'));
    assert.equal(textContent(afterSteering[1].content), 'Answer to: Also include tests.');
    await active.prompt('Fail now.');
    assert.equal(active.messages.findLast(m => m.role === 'assistant')?.stopReason, 'error');
    await close();
    active = await open(SessionManager.open(saved));
    await active.prompt('Retry follow-up.');
    const afterFailure = captured.at(-1)!.messages;
    assert.deepEqual(
      afterFailure.map(m => m.role),
      ['user'],
      'the immediately preceding exchange failed: none, never an older one',
    );
    await close();
    const fresh = SessionManager.inMemory(dir);
    fresh.appendCustomEntry('optchat.profile', { name: 'fixture' });
    active = await open(fresh);
    await active.prompt('Fresh session.');
    // The exchange is the memory's, not the session's: a new session (a restart, a switch from another engine) has it.
    const afterNew = captured.at(-1)!.messages;
    // Its requests are all those since the last answer: the failed one too, which never had one.
    assert.deepEqual(afterNew.map(m => m.role), ['user', 'user', 'assistant', 'user'], 'a new session carries the logged exchange');
    assert.ok(textContent(afterNew[0].content).endsWith('Fail now.'));
    assert.equal(textContent(afterNew[1].content), 'Retry follow-up.');
    assert.equal(textContent(afterNew[2].content), 'Answer to: Retry follow-up.');
    const main = join(dir, 'profiles', 'fixture', 'main');
    const log = readdirSync(main).flatMap(file => readFileSync(join(main, file), 'utf8').trim().split('\n'));
    assert.equal(log.length, 23, 'only actual requests, replies, one failure, one tool call and its result should be logged');
    const entries = log.map(line => JSON.parse(line) as { kind: string; text: string });
    const tools = entries.filter(e => e.kind === 'tool' || (e.kind === 'echo' && !e.text.startsWith('Agent ')));
    assert.deepEqual(
      tools.map(t => t.kind),
      ['tool', 'echo'],
      'by default the zoom call and its full result are logged, each as its own entry',
    );
    assert.equal(tools[0].text, 'zoom {"id":0,"n":1}');
    assert.match(tools[1].text, /^zoom: 0\+0\|user: /);
    assert.deepEqual(errors, []);
  } finally {
    if (session) {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      session.dispose();
    }
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME;
    else process.env.OPTCHAT_HOME = oldHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("main agent keeps Pi's AGENTS.md files and the allowed skills, with profile instructions last", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-prompt-'));
  const agentDir = join(dir, 'agent');
  const oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  try {
    createProfile('fixture');
    const profile = profilePath('fixture');
    saveConfig(profile, {
      ...loadConfig(profile),
      compactor: { provider: 'fixture', model: 'fixture', thinking: 'off' },
    });
    // The shared list for every profile (no profile key); 'not-installed' is skipped.
    writeFileSync(join(dir, 'skills.json'), JSON.stringify({ global: ['herdr', 'demo-skill', 'not-installed'], hide: ['hidden-skill'] }));
    writeFileSync(join(profile, 'AGENTS.md'), 'PROFILE_RULES');
    const skill = (root: string, name: string) => {
      mkdirSync(join(root, name), { recursive: true });
      writeFileSync(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: The ${name} skill.\n---\nBody`);
    };
    skill(join(agentDir, 'skills'), 'demo-skill');
    skill(join(agentDir, 'skills'), 'other-global');
    skill(join(agentDir, 'skills'), 'herdr');
    skill(join(dir, '.agents', 'skills'), 'own-skill');
    skill(join(dir, '.agents', 'skills'), 'hidden-skill');
    writeFileSync(join(agentDir, 'AGENTS.md'), 'GLOBAL_RULES');
    writeFileSync(join(dir, 'AGENTS.md'), 'REPO_RULES');
    writeFileSync(join(dir, 'bot-prompt.md'), '# DinoBot bot\nHOST_RULES\n');
    process.env.OPTCHAT_BOT_PROMPT = join(dir, 'bot-prompt.md');
    const systems: string[] = [];
    const runtime = await ModelRuntime.create({
      authPath: join(dir, 'auth.json'),
      modelsPath: null,
      modelsStorePath: join(dir, 'models-cache.json'),
      refreshOnCreate: false,
    });
    runtime.registerProvider('fixture', {
      baseUrl: 'https://invalid.local',
      apiKey: 'synthetic',
      api: 'openai-completions',
      models: [
        {
          id: 'fixture',
          name: 'Fixture',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100000,
          maxTokens: 1000,
        },
      ],
      streamSimple(model, context) {
        const system = textContent(context.messages.find(m => m.role === 'system')?.content);
        if (!isCompaction(context)) systems.push(system);
        const reply = answer(isCompaction(context) ? 'Summary.' : 'Done.');
        reply.api = model.api;
        reply.provider = model.provider;
        reply.model = model.id;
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
      cwd: dir,
      agentDir,
      settingsManager,
      noExtensions: true,
      noPromptTemplates: true,
      extensionFactories: [optchat],
    });
    await loader.reload();
    const manager = SessionManager.inMemory(dir);
    manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    session = (
      await createAgentSession({
        modelRuntime: runtime,
        model: runtime.getModel('fixture', 'fixture'),
        resourceLoader: loader,
        settingsManager,
        sessionManager: manager,
        tools: ['zoom', 'date', 'read'],
      })
    ).session;
    await session.bindExtensions({});
    await session.prompt('Hello.');
    const system = systems.at(-1) ?? '';
    assert.ok(system.includes('demo-skill'), 'a global skill on the shared list is listed');
    assert.ok(system.includes('<name>herdr</name>'), 'herdr is listed');
    assert.ok(!system.includes('not-installed'), 'a missing listed skill is skipped');
    assert.ok(!system.includes('other-global'), 'other global skills are not');
    assert.ok(system.includes('own-skill'), "the bot's own skills are listed");
    assert.ok(!system.includes('hidden-skill'), 'a hidden bot skill is not');
    assert.ok(!system.includes('Entries marked Historical'), 'no import guidance without imported history');
    const order = ['GLOBAL_RULES', 'REPO_RULES', 'HOST_RULES', 'PROFILE_RULES'].map(rule => system.indexOf(rule));
    assert.ok(
      order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])),
      'global, then repo AGENTS.md, then the host bot section, then profile instructions last',
    );
    assert.match(system, /<bot>\n# DinoBot bot\nHOST_RULES\n<\/bot>/);
  } finally {
    delete process.env.OPTCHAT_BOT_PROMPT;
    if (session) {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      session.dispose();
    }
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME;
    else process.env.OPTCHAT_HOME = oldHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a /skill: command is logged once, as its expansion, and never recovered as an unanswered input', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-skill-'));
  const oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  try {
    createProfile('fixture');
    const config = loadConfig(profilePath('fixture'));
    saveConfig(profilePath('fixture'), { ...config, compactor: { provider: 'fixture', model: 'fixture', thinking: 'off' } });
    mkdirSync(join(dir, 'skills', 'demo'), { recursive: true });
    writeFileSync(join(dir, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: Demo skill.\n---\n\nFollow the demo steps.\n');
    const runtime = await ModelRuntime.create({
      authPath: join(dir, 'auth.json'),
      modelsPath: null,
      modelsStorePath: join(dir, 'models-cache.json'),
      refreshOnCreate: false,
    });
    runtime.registerProvider('fixture', {
      baseUrl: 'https://invalid.local',
      apiKey: 'synthetic',
      api: 'openai-completions',
      models: [
        {
          id: 'fixture',
          name: 'Fixture',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100000,
          maxTokens: 1000,
        },
      ],
      streamSimple(model) {
        const reply = answer('Done.');
        reply.api = model.api;
        reply.provider = model.provider;
        reply.model = model.id;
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
      cwd: dir,
      agentDir: join(dir, 'agent'),
      settingsManager,
      noExtensions: true,
      noContextFiles: true,
      noSkills: true,
      additionalSkillPaths: [join(dir, 'skills')],
      noPromptTemplates: true,
      extensionFactories: [optchat],
    });
    await loader.reload();
    const manager = SessionManager.inMemory(dir);
    manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    session = (
      await createAgentSession({
        modelRuntime: runtime,
        model: runtime.getModel('fixture', 'fixture'),
        resourceLoader: loader,
        settingsManager,
        sessionManager: manager,
        tools: ['zoom', 'date'],
      })
    ).session;
    await session.bindExtensions({});
    await session.prompt('/skill:demo   Do the task. ');
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    session = undefined;
    const main = join(dir, 'profiles', 'fixture', 'main');
    const log = readdirSync(main)
      .flatMap(file => readFileSync(join(main, file), 'utf8').trim().split('\n'))
      .map(line => JSON.parse(line));
    assert.deepEqual(
      log.map(entry => entry.kind),
      ['user', 'talk'],
    );
    assert.match(log[0].text, /^<skill name="demo"[\s\S]*Follow the demo steps\.[\s\S]*Do the task\.$/);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'profiles', 'fixture', 'pending-inputs.json'), 'utf8')), []);
  } finally {
    if (session) {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      session.dispose();
    }
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME;
    else process.env.OPTCHAT_HOME = oldHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an aborted wait for summaries clears the working message', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-wait-'));
  const oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  const working: (string | undefined)[] = [];
  let stall = true,
    session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  try {
    createProfile('fixture');
    const config = loadConfig(profilePath('fixture'));
    saveConfig(profilePath('fixture'), { ...config, compactor: { provider: 'fixture', model: 'fixture', thinking: 'off' } });
    const runtime = await ModelRuntime.create({
      authPath: join(dir, 'auth.json'),
      modelsPath: null,
      modelsStorePath: join(dir, 'models-cache.json'),
      refreshOnCreate: false,
    });
    runtime.registerProvider('fixture', {
      baseUrl: 'https://invalid.local',
      apiKey: 'synthetic',
      api: 'openai-completions',
      models: [
        {
          id: 'fixture',
          name: 'Fixture',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100000,
          maxTokens: 1000,
        },
      ],
      streamSimple(model, context, options) {
        const compression = isCompaction(context);
        const reply = answer(compression ? 'Summary.' : 'Done.');
        reply.api = model.api;
        reply.provider = model.provider;
        reply.model = model.id;
        const stream = createAssistantMessageEventStream();
        if (compression && stall) {
          reply.stopReason = 'aborted';
          reply.errorMessage = 'closed';
          options?.signal?.addEventListener(
            'abort',
            () => {
              stream.push({ type: 'error', reason: 'aborted', error: reply });
              stream.end();
            },
            { once: true },
          );
        } else
          queueMicrotask(() => {
            stream.push({ type: 'done', reason: 'stop', message: reply });
            stream.end();
          });
        return stream;
      },
    });
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
    const loader = new DefaultResourceLoader({
      cwd: dir,
      agentDir: join(dir, 'agent'),
      settingsManager,
      noExtensions: true,
      noContextFiles: true,
      noSkills: true,
      noPromptTemplates: true,
      extensionFactories: [optchat],
    });
    await loader.reload();
    const manager = SessionManager.inMemory(dir);
    manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    session = (
      await createAgentSession({
        modelRuntime: runtime,
        model: runtime.getModel('fixture', 'fixture'),
        resourceLoader: loader,
        settingsManager,
        sessionManager: manager,
        tools: ['zoom', 'date'],
      })
    ).session;
    const ui = {
      setWorkingMessage: (message?: string) => {
        working.push(message);
      },
      notify() {},
      setStatus() {},
      setWidget() {},
      setTitle() {},
    } as unknown as ExtensionUIContext;
    await session.bindExtensions({ uiContext: ui });
    await session.prompt('First question. ' + 'padding '.repeat(400));
    working.length = 0;
    const second = session.prompt('Second question.');
    for (let i = 0; i < 200 && !working.includes('Waiting for OptChat summaries…'); i++)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(working, ['Waiting for OptChat summaries…'], 'the second turn waits for summaries');
    await session.abort();
    await second;
    assert.equal(working.at(-1), undefined, 'the message is cleared although the wait threw');
    assert.equal(working.length, 2);
  } finally {
    if (session) {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      session.dispose();
    }
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME;
    else process.env.OPTCHAT_HOME = oldHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

// A 1x1 PNG.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
test('typed text drops image placeholders and the image notes Pi appends', () => {
  const content = [
    {
      type: 'text',
      text: 'see\n\n[Image: original 4000x3000, displayed at 2000x1500. Multiply coordinates by 2.00 to map to original image.]\n[Image converted from image/gif to image/png.]',
    },
    { type: 'image', data: 'x', mimeType: 'image/png' },
  ];
  assert.deepEqual(typedText(content), { text: content[0].text, bare: 'see' });
  assert.equal(typedText([{ type: 'text', text: 'plain [Image: kept]' }]).bare, 'plain [Image: kept]');
});

test("inputs with images are claimed too, including /skill: commands and Pi's image notes", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-skill-'));
  const oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  try {
    createProfile('fixture');
    const config = loadConfig(profilePath('fixture'));
    saveConfig(profilePath('fixture'), { ...config, compactor: { provider: 'fixture', model: 'fixture', thinking: 'off' } });
    mkdirSync(join(dir, 'skills', 'demo'), { recursive: true });
    writeFileSync(join(dir, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: Demo skill.\n---\n\nFollow the demo steps.\n');
    const runtime = await ModelRuntime.create({
      authPath: join(dir, 'auth.json'),
      modelsPath: null,
      modelsStorePath: join(dir, 'models-cache.json'),
      refreshOnCreate: false,
    });
    runtime.registerProvider('fixture', {
      baseUrl: 'https://invalid.local',
      apiKey: 'synthetic',
      api: 'openai-completions',
      models: [
        {
          id: 'fixture',
          name: 'Fixture',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100000,
          maxTokens: 1000,
        },
      ],
      streamSimple(model) {
        const reply = answer('Done.');
        reply.api = model.api;
        reply.provider = model.provider;
        reply.model = model.id;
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
      cwd: dir,
      agentDir: join(dir, 'agent'),
      settingsManager,
      noExtensions: true,
      noContextFiles: true,
      noSkills: true,
      additionalSkillPaths: [join(dir, 'skills')],
      noPromptTemplates: true,
      extensionFactories: [optchat],
    });
    await loader.reload();
    const manager = SessionManager.inMemory(dir);
    manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    session = (
      await createAgentSession({
        modelRuntime: runtime,
        model: runtime.getModel('fixture', 'fixture'),
        resourceLoader: loader,
        settingsManager,
        sessionManager: manager,
        tools: ['zoom', 'date'],
      })
    ).session;
    await session.bindExtensions({});
    const images = [{ type: 'image' as const, data: PNG, mimeType: 'image/png' }];
    await session.prompt('/skill:demo go', { images });
    await session.prompt('look at this', { images });
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    session = undefined;
    const main = join(dir, 'profiles', 'fixture', 'main');
    const log = readdirSync(main)
      .flatMap(file => readFileSync(join(main, file), 'utf8').trim().split('\n'))
      .map(line => JSON.parse(line));
    assert.deepEqual(
      log.map(entry => entry.kind),
      ['user', 'talk', 'user', 'talk'],
    );
    // The Pi session's user messages carry the ids of their log entries, so a host can match the two without comparing text.
    assert.deepEqual(
      manager.getEntries().flatMap(e => (e.type === 'message' && e.message.role === 'user' ? [(e.message as { receipt?: string }).receipt] : [])),
      log.filter(entry => entry.kind === 'user').map(entry => entry.receipt),
    );
    assert.ok(log[0].receipt && log[0].receipt !== log[2].receipt);
    // The image is kept in the profile and named by path (as a Claude Code bot logs it), so it survives an engine switch.
    const kept = readdirSync(join(dir, 'profiles', 'fixture', 'images'));
    assert.equal(kept.length, 1);
    const line = `[image: ${join(dir, 'profiles', 'fixture', 'images', kept[0])} (read the file to see it)]`;
    assert.match(log[0].text, /^<skill name="demo"[\s\S]*\ngo\n\[image: /);
    assert.ok(log[0].text.endsWith(`\n${line}`));
    assert.equal(log[2].text, `look at this\n${line}`);
    assert.deepEqual(readFileSync(join(dir, 'profiles', 'fixture', 'images', kept[0])), Buffer.from(PNG, 'base64'));
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'profiles', 'fixture', 'pending-inputs.json'), 'utf8')), []);
  } finally {
    if (session) {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      session.dispose();
    }
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME;
    else process.env.OPTCHAT_HOME = oldHome;
    rmSync(dir, { recursive: true, force: true });
  }
});
