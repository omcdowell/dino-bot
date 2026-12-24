// LS1: "newest Sonnet" (`anthropic/claude-sonnet`) and a profile without a compactor, which follows the host's setting.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { claudeFirst } from '../src/claude-code.ts';
import type { ModelChoice } from '../src/compactor.ts';
import { HOST_SETTINGS_ENV, hostCompactor } from '../src/host-compactor.ts';
import { BUILTIN_SONNET, isModelRefusal, NEWEST_SONNET, newestFirst, newestSonnets, sonnetVersion } from '../src/newest-sonnet.ts';
import { followsHost, liveCompactor, loadConfig, saveConfig } from '../src/profiles.ts';

const TMP = join(import.meta.dirname, '..', '.test-tmp-newest-sonnet');
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
after(() => {
  delete process.env[HOST_SETTINGS_ENV];
  rmSync(TMP, { recursive: true, force: true });
});
let seq = 0;
const NEWEST: ModelChoice = { provider: 'anthropic', model: NEWEST_SONNET, thinking: 'medium' };
const SOL: ModelChoice = { provider: 'openai-codex', model: 'gpt-6.1-sol', thinking: 'low' };
const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));

describe('which Sonnet is the newest', () => {
  it('by version, then by date; a dated copy of a version comes after its plain name', () => {
    const at = (id: string, created_at: string) => ({ id, created_at });
    assert.deepEqual(
      newestSonnets([
        at('claude-sonnet-4-6', '2026-02-17'),
        at('claude-sonnet-5', '2026-06-29'),
        at('claude-sonnet-5-10', '2026-08-01'),
        at('claude-sonnet-5-9-20260701', '2026-07-01'),
        at('claude-sonnet-5-9', '2026-07-01'),
      ]),
      ['claude-sonnet-5-10', 'claude-sonnet-5-9', 'claude-sonnet-5-9-20260701', 'claude-sonnet-5', 'claude-sonnet-4-6'],
    );
  });

  it('never a preview, another family or an alias', () => {
    assert.deepEqual(
      newestSonnets([
        { id: 'claude-sonnet-6-preview' },
        { id: 'claude-sonnet-6-0', display_name: 'Claude Sonnet 6 (Preview)' },
        { id: 'claude-sonnet-7', line: 'opus' },
        { id: 'claude-opus-9' },
        { id: 'claude-fable-9' },
        { id: 'anthropic/claude-sonnet-9' },
        { id: 'claude-sonnet' },
        { id: 'claude-sonnet-latest' },
        { id: 'claude-sonnet-5-6', line: 'sonnet' },
      ]),
      ['claude-sonnet-5-6'],
    );
  });

  it('shown as a version', () => {
    assert.deepEqual(['claude-sonnet-5-6', 'claude-sonnet-5', 'claude-sonnet-4-5-20250929', 'sonnet'].map(sonnetVersion), [
      '5.6',
      '5',
      '4.5',
      null,
    ]);
  });

  it('a refusal is about the model, not about the account, a limit or the network', () => {
    for (const s of [
      'model_not_found',
      "There's an issue with the selected model (claude-sonnet-6). It may not exist or you may not have access to it.",
      '404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-sonnet-6"}}',
      '403 {"type":"error","error":{"type":"permission_error","message":"Your account does not have access to claude-sonnet-6"}}',
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"This model does not support the effort parameter."}}',
    ])
      assert.equal(isModelRefusal(s), true, s);
    for (const s of [
      'Not logged in · Please run /login',
      "You've hit your limit · resets 3pm",
      '429 rate_limit_error',
      '529 overloaded_error',
      '401 authentication_error',
      '403 {"error":{"type":"permission_error","message":"OAuth token has been revoked"}}',
      '400 {"error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API"}}',
      '400 {"error":{"type":"invalid_request_error","message":"prompt is too long: 250000 tokens > 200000 maximum"}}',
      'no answer in 90 s',
      'fetch failed',
    ])
      assert.equal(isModelRefusal(s), false, s);
  });
});

describe('newestFirst: a listed Sonnet that is refused', () => {
  const run = (refuse: string[], error = 'model_not_found') => {
    let now = 0;
    const asked: string[] = [];
    const first = newestFirst(() => now);
    return {
      asked,
      pass: (ms: number) => (now += ms),
      call: () =>
        first(['claude-sonnet-6', 'claude-sonnet-5-6', 'claude-sonnet-5-5'], async m => {
          asked.push(m);
          if (refuse.includes(m)) throw new Error(error);
          return m;
        }),
    };
  };
  it('the previous one answers, and the refused one is not asked again for an hour', async () => {
    const r = run(['claude-sonnet-6']);
    assert.equal(await r.call(), 'claude-sonnet-5-6');
    assert.equal(await r.call(), 'claude-sonnet-5-6');
    assert.deepEqual(r.asked, ['claude-sonnet-6', 'claude-sonnet-5-6', 'claude-sonnet-5-6']);
    r.pass(60 * 60_000 + 1);
    await r.call();
    assert.deepEqual(r.asked.slice(3), ['claude-sonnet-6', 'claude-sonnet-5-6']);
  });
  it('any other failure is thrown at once: another Sonnet would not help', async () => {
    const r = run(['claude-sonnet-6'], 'Not logged in');
    await assert.rejects(r.call(), /Not logged in/);
    assert.deepEqual(r.asked, ['claude-sonnet-6']);
  });
  it('all refused: the first reason, and the next call starts at the newest again', async () => {
    const r = run(['claude-sonnet-6', 'claude-sonnet-5-6', 'claude-sonnet-5-5']);
    await assert.rejects(r.call(), /model_not_found/);
    await assert.rejects(r.call(), /model_not_found/);
    assert.equal(r.asked[3], 'claude-sonnet-6');
  });
});

describe('a profile without a compactor follows the host', () => {
  function setup(config: Record<string, unknown>, settings?: unknown) {
    const dir = join(TMP, `p${++seq}`);
    mkdirSync(dir, { recursive: true });
    write(join(dir, 'config.json'), config);
    const file = join(dir, 'settings.json');
    if (settings !== undefined) write(file, settings);
    process.env[HOST_SETTINGS_ENV] = file;
    return { dir, file };
  }
  const host = (compaction: unknown) => ({ models: { compaction } });

  it("the host's compaction setting, whatever wrote it", () => {
    for (const [pick, want] of [
      [NEWEST, NEWEST],
      [{ provider: 'claude-code', model: 'sonnet', thinking: 'medium' }, NEWEST],
      [
        { provider: 'claude-code', model: 'claude-sonnet-5-5', thinking: 'low' },
        { provider: 'anthropic', model: 'claude-sonnet-5-5', thinking: 'low' },
      ],
      [
        { provider: 'x', model: 'y', thinking: null },
        { provider: 'x', model: 'y', thinking: 'off' },
      ],
      [SOL, SOL],
    ])
      assert.deepEqual(loadConfig(setup({}, host(pick)).dir).compactor, want);
  });

  it("no host setting: the sign-in's own row, else the default; a bot's own choice is never replaced", () => {
    assert.deepEqual(loadConfig(setup({ subscription: 'chatgpt' }, {}).dir).compactor, SOL);
    assert.deepEqual(loadConfig(setup({}).dir).compactor, NEWEST);
    assert.deepEqual(loadConfig(setup({ compactor: SOL }, host(NEWEST)).dir).compactor, SOL);
    assert.equal(hostCompactor({}), null);
  });

  it('a compactor that is there but broken is still an error', () => {
    assert.throws(() => loadConfig(setup({ compactor: { provider: 'anthropic' } }, host(NEWEST)).dir), /Invalid profile config/);
  });

  it('saving other settings does not write a copy; picking another model does', () => {
    const { dir } = setup({ previousExchange: true }, host(NEWEST));
    const config = loadConfig(dir);
    assert.equal(followsHost(config), true);
    saveConfig(dir, { ...config, summaryAcceptBytes: 600 });
    const saved = () => JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
    assert.deepEqual([saved().compactor, saved().summaryAcceptBytes], [undefined, 600]);
    saveConfig(dir, { ...config, compactor: SOL });
    assert.deepEqual(saved().compactor, SOL);
  });

  it('an open chat takes the host setting changed since', () => {
    const { dir, file } = setup({}, host(NEWEST));
    const live = liveCompactor(dir, loadConfig(dir));
    assert.deepEqual(live(), NEWEST);
    write(file, host(SOL));
    utimesSync(file, new Date(), new Date(Date.now() + 5000));
    assert.deepEqual(live(), SOL);
    writeFileSync(file, '{');
    utimesSync(file, new Date(), new Date(Date.now() + 9000));
    assert.deepEqual(live(), SOL, 'an unreadable file keeps the last good one');
  });

  it("an unset profile's Claude summary goes to Claude Code, as the newest Sonnet", async () => {
    const { dir } = setup({}, host(NEWEST));
    const asked: string[] = [];
    const none = async (): Promise<string> => assert.fail('not pi');
    const compress = claudeFirst({
      ask: async req => (asked.push(`${req.model} ${req.thinking}`), { text: 'line', model: BUILTIN_SONNET }),
      cwd: dir,
      choice: liveCompactor(dir, loadConfig(dir)),
      system: () => 's',
      accepted: () => 512,
      pi: none,
      light: () => undefined,
      piOn: () => none,
      onUsage: () => {},
      notice: () => {},
    });
    assert.equal(
      await compress({ context: '<chat>\n</chat>', source: 'long '.repeat(50), merge: false }, new AbortController().signal),
      'line',
    );
    assert.deepEqual(asked, ['claude-sonnet medium']);
    assert.equal(existsSync(join(dir, 'config.json')), true);
  });
});
