/** A summary model that is not there (withdrawn, renamed, not open to the account) is a fault of the setup, not of a message. */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { createCompressor } from '../src/compactor.ts';
import { Memory, UNBUILT, type Compressor, type Escalation } from '../src/memory.ts';
import { classify, CompactorError } from '../src/provider-error.ts';
import { backgroundDir, backgroundState, importStep, runBackground, startBackground } from '../src/import/auto.ts';
import type { ImportedEntry } from '../src/import/job.ts';

const TMP = resolve(import.meta.dirname, '../../.test-tmp-oc-mm');
mkdirSync(TMP, { recursive: true });
after(() => rmSync(TMP, { recursive: true, force: true }));

const MODEL = 'anthropic/claude-sonnet-4-5';
const GONE = '404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-sonnet-4-5"},"request_id":"req_1"}';
const gone = () => new CompactorError(GONE, 404, undefined, MODEL);
const long = (i: number) => `Message ${i}: ${'detail '.repeat(100)}`;

async function live(
  compress: Compressor,
  retryMs: number,
  run: (m: Memory, seen: { log: string; warned: string[]; sent: Escalation[] }) => Promise<void>,
) {
  const dir = mkdtempSync(join(TMP, 'live-')),
    seen = { log: join(dir, 'errors.jsonl'), warned: [] as string[], sent: [] as Escalation[] };
  const memory = new Memory(
    join(dir, 'memory'),
    compress,
    s => seen.warned.push(s),
    128_000,
    8,
    retryMs,
    seen.log,
    async e => void seen.sent.push(e),
  );
  try {
    await run(memory, seen);
  } finally {
    await memory.close();
  }
}

test('live memory: a withdrawn model makes no fallback line and no escalation; summaries carry on once a model answers', async () => {
  let refusals = 0,
    answers = false;
  const compress: Compressor = async input => {
    await new Promise(r => setTimeout(r, 1));
    if (answers) return input.source.slice(0, 100);
    refusals++;
    throw gone();
  };
  await live(compress, 2, async (memory, seen) => {
    for (let i = 0; i < 10; i++) memory.append('user', long(i));
    const settled = memory.settle(AbortSignal.timeout(20_000), true);
    settled.catch(() => {}); // Awaited below; a failed check before that closes the memory.
    // Well past the three tries after which a refused message gets its fallback line.
    while (refusals < 8 + 5 && memory.tree.size < 10) await new Promise(r => setTimeout(r, 2));
    assert.deepEqual(
      [...memory.tree.values()].map(n => n.text),
      [],
      'nothing built, so no fallback line',
    );
    assert.deepEqual(seen.sent, [], 'nothing escalated');
    assert.equal(seen.warned.length, 1, 'said once, not once per message');
    for (const said of [seen.warned[0], memory.lastError!]) {
      assert.ok(said.includes(MODEL), said);
      assert.match(said, /Choose another summary model/);
      assert.match(said, /carry on by themselves/);
      assert.doesNotMatch(said, /404|credits|\{/);
    }
    answers = true;
    await settled;
    assert.equal(memory.pending, 0);
    assert.equal(memory.lastError, undefined);
    assert.ok([...memory.tree.values()].every(n => !n.text.includes('not summarised')));
    const errors = readFileSync(seen.log, 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l));
    assert.ok(errors.every(e => !e.fallback && e.retryAt && e.error === GONE && e.status === 404));
  });
});

const imported = (n: number): ImportedEntry[] =>
  Array.from({ length: n }, (_, i) => ({
    kind: 'user' as const,
    text: long(i),
    date: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    receipt: `import:codex:c:${i}`,
    origin: { source: 'codex', conversation: 'c', message: String(i), title: 't' },
  }));

test('background import: a withdrawn model stops it in plain words, and running it again carries on', { timeout: 60_000 }, async t => {
  // Memory's own retry waits (10 s, then 20 s) pass at once.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 11, 1) });
  const dir = mkdtempSync(join(TMP, 'import-'));
  assert.ok(startBackground(dir, imported(12)));
  let calls = 0,
    answers = false;
  const built: string[] = [];
  const compress: Compressor = async input => {
    if (++calls > 5 && !answers) throw gone();
    built.push(`${input.part!.l}/${input.part!.i}`);
    return `line ${input.part!.l}/${input.part!.i}`;
  };
  const run = async () => {
    let done = false;
    const ended = runBackground(dir, compress, new AbortController().signal).finally(() => (done = true));
    while (!done) {
      t.mock.timers.tick(1000);
      await new Promise(r => setImmediate(r));
    }
    return ended;
  };
  const first = await run();
  const tree = readdirSync(backgroundDir(dir), { recursive: true, encoding: 'utf8' }).filter(f => /tree\/.*\.jsonl$/.test(f));
  assert.deepEqual(
    tree.flatMap(f => readFileSync(join(backgroundDir(dir), f), 'utf8').split('\n')).filter(l => l.includes('not summarised')),
    [],
    'no fallback line',
  );
  assert.equal(first.status, 'no-model');
  const state = backgroundState(dir)!;
  assert.equal(state.status, 'no-model');
  assert.equal(state.resumeAfter, undefined, 'it can go on the moment another model is chosen');
  assert.equal(Date.parse(state.retryAt!) - Date.now() <= 15 * 60_000, true, 'its owner asks again by itself');
  for (const said of [state.reason!, (first as { reason: string }).reason, await importStep(dir, 'status')]) {
    assert.ok(said.includes(MODEL), said);
    assert.match(said, /importCompactor/);
    assert.doesNotMatch(said, /404|rate.?limit|credits|\{"type/);
  }
  const before = calls;
  assert.equal((await run()).status, 'no-model', 'still missing');
  assert.equal(calls - before, 1, 'one call finds that out');
  answers = true;
  assert.deepEqual(await run(), { status: 'ready' });
  assert.equal(backgroundState(dir)!.reason, undefined);
  assert.equal(new Set(built).size, built.length, 'finished summaries are kept, not paid for again');
});

test('a turn does not wait for a missing model, and short messages still show in full', async () => {
  let refusals = 0;
  await live(
    async () => {
      refusals++;
      throw gone();
    },
    10_000,
    async (memory, seen) => {
      memory.append('user', long(0));
      // The hold is a minute: a turn that waits for a second attempt runs into this timeout.
      await memory.settle(AbortSignal.timeout(2000));
      const [e] = readFileSync(seen.log, 'utf8')
        .trim()
        .split('\n')
        .map(l => JSON.parse(l));
      assert.equal(Date.parse(e.retryAt) - Date.parse(e.time), 60_000);
      memory.append('user', 'a short question');
      await memory.settle(AbortSignal.timeout(2000));
      assert.ok(memory.render().includes(UNBUILT));
      assert.match(memory.render(), /1\+1\|user: a short question/);
      assert.equal(refusals, 1, 'and none of it called the provider');
    },
  );
});

test('a network error during the hold does not make it say so again; another model does', async () => {
  let calls = 0;
  await live(
    async () => {
      calls++;
      if (calls % 2 === 0) throw new Error('terminated');
      throw new CompactorError(GONE, 404, undefined, calls < 6 ? MODEL : 'anthropic/other');
    },
    1,
    async (memory, seen) => {
      memory.append('user', long(0));
      const settled = memory.settle(AbortSignal.timeout(20_000), true);
      settled.catch(() => {});
      while (calls < 8) await new Promise(r => setTimeout(r, 2));
      const said = seen.warned.filter(w => w.includes('is not available'));
      assert.equal(said.length, 2, said.join('\n'));
      assert.ok(said[0].includes(MODEL) && said[1].includes('anthropic/other'));
    },
  );
});

const raw = (status: number, body: unknown) => `${status} ${JSON.stringify(body)}`;
test('a missing model is told by 404, 410, and the providers own codes and sentences', () => {
  const missing: [string, string][] = [
    ['Anthropic', GONE],
    ['a 410', '410 Gone'],
    ['OpenAI', '404: {"message":"The model `gpt-x` does not exist","type":"invalid_request_error","param":null,"code":"model_not_found"}'],
    ['OpenAI, a 400', raw(400, { error: { message: 'x', type: 'invalid_request_error', code: 'model_not_found' } })],
    ['OpenAI, a 403', raw(403, { error: { message: 'x', type: 'invalid_request_error', code: 'model_not_found' } })],
    ['Copilot', raw(400, { error: { message: 'The requested model is not supported.', code: 'model_not_supported' } })],
    ['Z.ai', raw(400, { error: { code: '1211', message: 'Unknown Model, please check the model code.' } })],
    ['Z.ai, a number', raw(400, { error: { code: 1211, message: 'Unknown Model' } })],
    ['Z.ai, modelCode', raw(400, { error: { code: '1214', message: 'modelCode: does not exist' } })],
    ['OpenRouter', '400: {"message":"nope/nope is not a valid model ID","code":400}'],
    ['xAI', raw(400, { code: 'invalid-argument', error: 'Model not found: grok-1' })],
    ['xAI, quoted by the SDK', '400 "Model not found: grok-1"'],
    [
      'DeepSeek',
      raw(400, { error: { message: 'The supported API model names are a or b, but you passed c.', type: 'invalid_request_error' } }),
    ],
    ['Bedrock', 'Validation error: The provided model identifier is invalid.'],
    ['Bedrock, 404', 'ResourceNotFoundException: This model version has reached the end of its life.'],
    ['Codex', raw(400, { detail: "The 'gpt-5.4' model is not supported when using Codex with a ChatGPT account." })],
    ['Claude Code, a completion', 'Compactor (Claude Code): api-error model_not_found'],
    [
      'Claude Code',
      "Compactor (Codex): Claude Code returned an error result: There's an issue with the selected model (claude-x). It may not exist or you may not have access to it.",
    ],
    ['agy', 'Compactor (Antigravity): model claude-x is not recognized'],
    [
      'agy, with its head',
      'Compactor (Antigravity): Error: invalid model selection (--model "claude-x" from flag): model claude-x is not recognized',
    ],
  ];
  for (const [name, message] of missing) assert.equal(classify(new Error(message)), 'no-model', name);
});

test('a refused message stays the fault of the message, also when it talks about missing models', () => {
  const said =
    'Model not found: x. model_not_found 404 {"error":{"code":"model_not_found"}} There\'s an issue with the selected model (x). x is not a valid model ID';
  for (const status of [400, 413, 422])
    for (const message of [
      raw(status, { type: 'error', error: { type: 'invalid_request_error', message: `messages.0: unexpected text: ${said}` } }),
      `${status}: ${JSON.stringify({ message: `Invalid prompt: "${said}"`, code: 'invalid_prompt', type: 'invalid_request_error' })}`,
      `${status} Invalid request, got: ${said}`,
      raw(status, { detail: `Bad input: ${said}` }),
    ])
      assert.equal(classify(new Error(message)), 'permanent', message);
  assert.equal(classify(new Error(raw(401, { error: { message: 'no' } }))), 'transient');
  assert.equal(classify(new Error(raw(403, { error: { message: 'no' } }))), 'transient');
  assert.equal(classify(new Error(raw(500, { error: { message: `failed on: ${said}` } }))), 'transient');
});

test("the providers' raw answers through pi-ai's adapters, and a model pi no longer lists, name the model asked", async () => {
  const dir = mkdtempSync(join(TMP, 'sdk-')),
    realFetch = globalThis.fetch;
  const coded = (code: string) => JSON.stringify({ error: { message: 'no such model', type: 'invalid_request_error', code } });
  const answers: [string, number, string, ReturnType<typeof classify>][] = [
    ['anthropic-messages', 404, GONE.slice(4), 'no-model'],
    ['anthropic-messages', 410, '{}', 'no-model'],
    ['anthropic-messages', 413, '{"type":"error","error":{"type":"request_too_large","message":"too large"}}', 'permanent'],
    ...(['openai-completions', 'openai-responses'] as const).flatMap((api): [string, number, string, ReturnType<typeof classify>][] => [
      [api, 404, coded('model_not_found'), 'no-model'],
      [api, 410, '', 'no-model'],
      [api, 400, coded('model_not_found'), 'no-model'],
      [api, 400, coded('model_not_supported'), 'no-model'],
      [api, 400, '{"code":"invalid-argument","error":"Model not found: grok-1"}', 'no-model'],
      [api, 400, coded('invalid_prompt'), 'permanent'],
      [api, 422, coded('invalid_prompt'), 'permanent'],
    ]),
  ];
  try {
    const runtime = await ModelRuntime.create({
      authPath: join(dir, 'auth.json'),
      modelsPath: null,
      modelsStorePath: join(dir, 'models.json'),
      refreshOnCreate: false,
    });
    for (const api of ['anthropic-messages', 'openai-completions', 'openai-responses'] as const)
      runtime.registerProvider(`test-${api}`, {
        baseUrl: 'http://127.0.0.1:9',
        apiKey: 'synthetic',
        api,
        models: [
          {
            id: 'compactor',
            name: 'Synthetic compactor',
            reasoning: false,
            input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200000,
            maxTokens: 1000,
          },
        ],
      });
    const registry = new ModelRegistry(runtime);
    const ask = (provider: string, model: string) =>
      createCompressor(registry, () => ({ provider, model, thinking: 'off' }))(
        { context: '<chat>\n</chat>', source: 'user: ' + 'x'.repeat(600), merge: false },
        new AbortController().signal,
      ).then(
        () => assert.fail('expected a refusal'),
        (e: unknown) => e as CompactorError,
      );
    for (const [api, status, body, expected] of answers) {
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        return new Response(body, { status, headers: { 'content-type': 'application/json' } });
      };
      const error = await ask(`test-${api}`, 'compactor');
      assert.equal(classify(error), expected, `${api} ${status}: ${error.message}`);
      assert.equal(error.model, `test-${api}/compactor`);
      assert.equal(calls, 1, `${api} ${status}: asked once`);
    }
    const error = await ask('test-openai-responses', 'withdrawn');
    assert.equal(classify(error), 'no-model');
    assert.equal(error.model, 'test-openai-responses/withdrawn');
  } finally {
    globalThis.fetch = realFetch;
  }
});
