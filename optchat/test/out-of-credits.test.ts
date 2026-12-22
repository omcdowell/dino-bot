import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { createCompressor } from '../src/compactor.ts';
import { Memory, UNBUILT, type Compression, type Compressor, type Escalation } from '../src/memory.ts';
import { classify, CompactorError } from '../src/provider-error.ts';
import { backgroundState, runBackground, startBackground } from '../src/import/auto.ts';
import type { ImportedEntry } from '../src/import/job.ts';

const TMP = resolve(import.meta.dirname, '../../.test-tmp-optchat-credits');
mkdirSync(TMP, { recursive: true });
after(() => rmSync(TMP, { recursive: true, force: true }));

/** Anthropic's answer without credits: a 400 that calls itself an invalid request (anthropics/claude-code#114296). */
const ANTHROPIC =
  '400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."},"request_id":"req_011CeGphKfhi1XAd3tJp1z1E"}';
const INVALID =
  '400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.0.content.1.text: text content blocks must be non-empty"},"request_id":"req_1"}';
const TERMS =
  '400 {"type":"error","error":{"type":"invalid_request_error","message":"This request was blocked as it seems to violate Anthropic\'s Terms of Service restrictions on reverse engineering or duplicating model outputs"}}';
const openRouter = (status: number, limit_source: string, message: string) =>
  `${status}: ${JSON.stringify({ code: status, message, metadata: { limit_source } })}`;
const refused = (message: string) => new CompactorError(message, Number(/^\d{3}/.exec(message)?.[0]) || undefined);

test('an account without credits is told apart from a busy provider and from a refused message', () => {
  const credits: [string, string][] = [
    ['Anthropic, no credits', ANTHROPIC],
    [
      'Anthropic, own monthly limit',
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits. You will regain access on 2026-09-01 at 00:00 UTC."}}',
    ],
    ['Anthropic, billing_error', '402 {"type":"error","error":{"type":"billing_error","message":"Payment required"}}'],
    [
      'Anthropic, enforced limit',
      '429 {"type":"error","error":{"type":"rate_limit_error","message":"You have reached your API usage limits: x","details":{"error_code":"enforced_spend_limit_reached"}}}',
    ],
    [
      'OpenAI completions',
      '429: {"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","param":null,"code":"insufficient_quota"}',
    ],
    ['OpenAI responses', 'OpenAI API error (429): {"message":"No credits.","type":"insufficient_quota","code":"credit_balance_exhausted"}'],
    ['OpenRouter credits', openRouter(402, 'openrouter_credits', 'Insufficient credits')],
    [
      'OpenRouter budget',
      openRouter(403, 'openrouter_workspace_budget', 'Budget limit exceeded (weekly limit). $52.00 of $50.00 used; resets 2026-10-12.'),
    ],
    ['OpenRouter key, older body', '403: {"message":"Key limit exceeded (daily limit). Manage it at openrouter.ai","code":403}'],
    ['Copilot', '402: {"message":"You have exceeded your monthly quota","code":"quota_exceeded"}'],
    ['Copilot, plain', '402 You have no quota'],
    ['OpenCode Zen', '401: {"type":"CreditsError","message":"Insufficient balance"}'],
    ['OpenCode Zen, Anthropic route', '401 {"type":"error","error":{"type":"MonthlyLimitError","message":"Monthly limit reached"}}'],
    ['Google', '402: {"message":"Your prepayment credits are depleted. Please go to AI Studio","code":"payment_required"}'],
    ['Codex CLI', 'Compactor (Codex): Quota exceeded. Check your plan and billing details.'],
    ['Codex CLI, plan', 'Compactor (Codex): Your workspace is out of credits. Add credits to continue.'],
    ['Codex CLI, status', 'Compactor (Codex): unexpected status 402 Payment Required: {"error":{"message":"x"}}, url: https://example.com'],
    ['Claude Code job', 'Compactor (Claude Code): api-error billing_error'],
    ['Claude Code text', 'Compactor (Claude Code): Credit balance is too low'],
    ['Claude Code, API text', `Compactor (Claude Code): API Error: ${ANTHROPIC}`],
  ];
  for (const [name, message] of credits) assert.equal(classify(new Error(message)), 'credits', name);
  // The engine's own guess of the status (429 for any quota word, 400 for a job that threw) does not hide it.
  assert.equal(classify(new CompactorError('Compactor (Codex): Quota exceeded. Check your plan and billing details.', 429)), 'credits');
  assert.equal(classify(new CompactorError('Payment required', 402)), 'credits');

  assert.equal(classify(refused(openRouter(402, 'openrouter_in_flight_budget', 'Too many requests in flight'))), 'busy');
  assert.equal(classify(refused('429 {"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}')), 'busy');
  // Google sends OpenAI's sentence for its per-minute limits; only the code tells credits.
  assert.equal(
    classify(
      refused(
        '429 {"error":{"code":429,"message":"You exceeded your current quota, please check your plan","status":"RESOURCE_EXHAUSTED"}}',
      ),
    ),
    'busy',
  );
  assert.equal(classify(refused(INVALID)), 'permanent');
  assert.equal(classify(refused(TERMS)), 'permanent');
  assert.equal(classify(new CompactorError(TERMS.slice(4), 403)), 'permanent');
  assert.equal(classify(refused('403: {"message":"This model is not available in your region","code":403}')), 'transient');
});

test('a message that talks about credits is not taken for an account without them', () => {
  const said = 'Your credit balance is too low to access the Anthropic API. insufficient_quota 402 {"error":{"code":"insufficient_quota"}}';
  for (const message of [
    `400 ${JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: `messages.0: unexpected text: ${said}` } })}`,
    `400: ${JSON.stringify({ message: `Invalid prompt: "${said}"`, code: 'invalid_prompt', type: 'invalid_request_error' })}`,
    `400 Invalid request, got: ${said}`,
    `Compactor (Codex): invalid_request_error: ${said}`,
  ])
    assert.equal(classify(new Error(message)), 'permanent', message);
  assert.equal(classify(new Error(`500 ${JSON.stringify({ error: { type: 'api_error', message: `failed on: ${said}` } })}`)), 'transient');
});

test("the providers' raw answers still say it after pi-ai's own wording of them", async () => {
  const dir = mkdtempSync(join(TMP, 'sdk-')),
    realFetch = globalThis.fetch;
  const anthropicBody = ANTHROPIC.slice(4),
    openAi = { message: 'You exceeded your current quota.', type: 'insufficient_quota', param: null, code: 'credit_balance_exhausted' };
  const answers: [string, number, string, ReturnType<typeof classify>][] = [
    ['anthropic-messages', 400, anthropicBody, 'credits'],
    ['anthropic-messages', 400, INVALID.slice(4), 'permanent'],
    ['anthropic-messages', 401, '{"type":"error","error":{"type":"CreditsError","message":"Insufficient balance"}}', 'credits'],
    ['openai-completions', 429, JSON.stringify({ error: openAi }), 'credits'],
    ['openai-responses', 429, JSON.stringify({ error: openAi }), 'credits'],
    ['openai-completions', 402, '{"error":{"message":"You have exceeded your monthly quota","code":"quota_exceeded"}}', 'credits'],
    ['openai-responses', 402, '{"error":{"message":"You have exceeded your monthly quota","code":"quota_exceeded"}}', 'credits'],
    ['openai-completions', 402, '[{"error":{"message":"Your prepayment credits are depleted.","code":402}}]', 'credits'],
    [
      'openai-completions',
      403,
      openRouter(403, 'openrouter_key_limit', 'Key limit exceeded').replace(/^403: (.*)$/, '{"error":$1}'),
      'credits',
    ],
    ['openai-completions', 402, openRouter(402, 'openrouter_in_flight_budget', 'Wait').replace(/^402: (.*)$/, '{"error":$1}'), 'busy'],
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
    for (const [api, status, body, expected] of answers) {
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        return new Response(body, { status, headers: { 'content-type': 'application/json' } });
      };
      const compress = createCompressor(registry, () => ({ provider: `test-${api}`, model: 'compactor', thinking: 'off' }));
      const error = await compress(
        { context: '<chat>\n</chat>', source: 'user: ' + 'x'.repeat(600), merge: false },
        new AbortController().signal,
      ).then(
        () => assert.fail('expected a refusal'),
        (e: unknown) => e as Error,
      );
      assert.equal(classify(error), expected, `${api} ${status}: ${error.message}`);
      assert.equal(calls, 1, `${api} ${status}: asked once`);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

const long = (i: number) => `Message ${i}: ${'detail '.repeat(100)}`;
const lines = (file: string) =>
  readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map(l => JSON.parse(l));

async function live(
  compress: Compressor,
  retryMs: number,
  run: (m: Memory, seen: { log: string; warned: string[]; sent: Escalation[] }) => Promise<void>,
) {
  const dir = mkdtempSync(join(TMP, 'live-')),
    seen = { log: join(dir, 'compactor-errors.jsonl'), warned: [] as string[], sent: [] as Escalation[] };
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

/** Refuses with `message` until `paid`, then answers. `most` is the most calls at once since the first burst. */
function account(message: string, retryMs: number) {
  const a = { paid: false, refusals: 0, answered: [] as string[], at: [] as number[], running: 0, most: 0 };
  const compress = async (input: Compression) => {
    a.at.push(Date.now());
    a.running++;
    if (a.refusals >= 8) a.most = Math.max(a.most, a.running);
    await new Promise(r => setTimeout(r, 1));
    a.running--;
    if (!a.paid) {
      a.refusals++;
      throw refused(message);
    }
    a.answered.push(`${input.part?.l}/${input.part?.i}`);
    return input.source.slice(0, 100);
  };
  return Object.assign(a, { compress, retryMs });
}

for (const [name, message] of [
  ['a 402', '402 {"error":{"message":"Insufficient credits","code":402}}'],
  ["Anthropic's 400", ANTHROPIC],
])
  test(`live memory: ${name} for want of credits holds the compactor, makes no fallback line, and carries on once paid`, async () => {
    const a = account(message, 2);
    await live(a.compress, a.retryMs, async (memory, seen) => {
      for (let i = 0; i < 10; i++) memory.append('user', long(i));
      const settled = memory.settle(AbortSignal.timeout(20_000), true);
      // Well past the three tries after which a refused message gets its fallback line.
      while (a.refusals < 8 + 5) await new Promise(r => setTimeout(r, 2));
      assert.equal(memory.tree.size, 0, 'nothing built, so no fallback line');
      assert.equal(a.most, 1, 'one call at a time finds out whether credits were added');
      assert.match(memory.lastError!, /^Out of credits: /);
      assert.match(memory.lastError!, /after credits are added/);
      assert.deepEqual(seen.warned.length, 1, 'said once, not once per message');
      assert.match(seen.warned[0], /Out of credits/);
      a.paid = true;
      await settled;
      assert.equal(memory.pending, 0);
      assert.equal(memory.lastError, undefined);
      assert.ok([...memory.tree.values()].every(n => !n.text.includes('not summarised')));
      assert.deepEqual(seen.sent, [], 'nothing escalated');
      assert.equal(new Set(a.answered).size, a.answered.length, 'no summary is paid for twice');
      const errors = lines(seen.log);
      assert.ok(errors.every(e => !e.fallback && e.retryAt));
      assert.match(errors[0].error, /credit/i, "the log keeps the provider's own words");
    });
  });

for (const [name, message, reason] of [
  ['a real invalid request', INVALID, 'HTTP 400'],
  ['a Terms of Service block', TERMS, 'blocked by the provider'],
])
  test(`live memory: ${name} still gets its fallback line after three tries`, async () => {
    let calls = 0;
    await live(
      async () => {
        calls++;
        throw refused(message);
      },
      2,
      async (memory, seen) => {
        memory.append('user', long(0));
        await memory.settle(AbortSignal.timeout(5000), true);
        assert.equal(calls, 3);
        assert.match(memory.node({ l: 0, i: 0 })!.text, new RegExp(`not summarised: ${reason}`));
        assert.equal(seen.sent.length, 1);
      },
    );
  });

test('retries while out of credits start slow and never wait longer than 15 minutes, whatever Retry-After says', async () => {
  const waits: number[] = [];
  for (const retryAfter of [undefined, 8.4 * 24 * 3600_000])
    await live(
      async () => {
        throw new CompactorError(
          '402 {"error":{"message":"You have exceeded your monthly quota","code":"quota_exceeded"}}',
          402,
          retryAfter,
        );
      },
      10_000,
      async (memory, seen) => {
        memory.append('user', long(0));
        await memory.settle(AbortSignal.timeout(5000));
        const [e] = lines(seen.log);
        waits.push(Date.parse(e.retryAt) - Date.parse(e.time));
      },
    );
  assert.deepEqual(waits, [60_000, 60_000]);
});

test('a turn does not wait for an account without credits; short messages still show in full', async () => {
  const a = account(ANTHROPIC, 10_000);
  await live(a.compress, a.retryMs, async memory => {
    memory.append('user', long(0));
    // The hold is a minute: a turn that waits for a second attempt runs into this timeout.
    await memory.settle(AbortSignal.timeout(2000));
    assert.equal(a.refusals, 1);
    assert.ok(memory.render().includes(UNBUILT));
    // Messages logged during the hold, more long ones than the pipeline takes at once.
    for (let i = 1; i <= 12; i++) memory.append('echo', long(i));
    memory.append('user', 'a short question');
    memory.append('talk', 'a short answer');
    await memory.settle(AbortSignal.timeout(2000));
    assert.match(memory.render(), /13\+1\|user: a short question\n14\+1\|talk: a short answer/);
    assert.equal(a.refusals, 1, 'and none of it called the provider');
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
async function background(run: (dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(TMP, 'import-'));
  assert.ok(startBackground(dir, imported(12)));
  await run(dir);
}

for (const [name, message] of [
  ['a 402', '402 {"error":{"message":"Insufficient credits","code":402}}'],
  ["Anthropic's 400", ANTHROPIC],
])
  test(`background import: ${name} for want of credits stops it in plain words, and running it again carries on`, async () => {
    await background(async dir => {
      let calls = 0,
        paid = false;
      const built: string[] = [];
      const compress: Compressor = async input => {
        if (++calls > 5 && !paid) throw refused(message);
        built.push(`${input.part!.l}/${input.part!.i}`);
        return `line ${input.part!.l}/${input.part!.i}`;
      };
      const run = () => runBackground(dir, compress, new AbortController().signal);
      const first = await run();
      assert.equal(first.status, 'out-of-credits');
      const state = backgroundState(dir)!;
      assert.equal(state.status, 'out-of-credits');
      assert.equal(state.resumeAfter, undefined, 'it can go on the moment credits are added');
      for (const reason of [state.reason!, (first as { reason: string }).reason]) {
        assert.match(reason, /^Out of credits: /);
        assert.match(reason, /carries on .*after credits are added/);
        assert.doesNotMatch(reason, /rate.?limit|402|400|\{/);
      }
      assert.equal((await run()).status, 'out-of-credits', 'still none');
      paid = true;
      assert.deepEqual(await run(), { status: 'ready' });
      assert.equal(backgroundState(dir)!.reason, undefined);
      assert.equal(new Set(built).size, built.length, 'finished summaries are kept, not paid for again');
    });
  });

for (const [name, message] of [
  ['a real invalid request', INVALID],
  ['a Terms of Service block', TERMS],
])
  test(`background import: ${name} does not stop it`, { timeout: 90_000 }, async t => {
    // Memory's own retry waits (10 s, then 20 s) pass at once.
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 11, 1) });
    await background(async dir => {
      let refusals = 0,
        done = false;
      const compress: Compressor = async input => {
        if (input.part!.l === 0 && input.part!.i === 3) {
          refusals++;
          throw refused(message);
        }
        return 'line';
      };
      const ended = runBackground(dir, compress, new AbortController().signal).finally(() => (done = true));
      while (!done) {
        t.mock.timers.tick(1000);
        await new Promise(r => setImmediate(r));
      }
      assert.equal((await ended).status, 'ready');
      assert.equal(refusals, 3);
    });
  });
