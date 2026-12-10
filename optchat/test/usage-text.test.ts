import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { usageText } from '../src/usage-page.ts';
import { UsageLedger } from '../src/usage.ts';

const TMP = join(import.meta.dirname, '..', '..', '.test-tmp-optchat-usage-text');
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
after(() => rmSync(TMP, { recursive: true, force: true }));

test('usage as text (no TUI) gives this session by role and model, then today and all time', () => {
  const usage = new UsageLedger(TMP);
  const now = Date.parse('2026-06-10T12:00:00Z');
  const spend = (role: 'main' | 'compactor', model: string, cost: number, session: string, date: string) =>
    usage.add({
      date,
      role,
      model,
      session,
      usage: {
        input: 0,
        output: 1_000,
        cacheRead: 900,
        cacheWrite: 100,
        totalTokens: 2_000,
        cost: { input: 0, output: cost, cacheRead: 0, cacheWrite: 0, total: cost },
      },
    });
  spend('main', 'claude-opus-5-5', 2, 'now', '2026-06-10T11:00:00Z');
  spend('compactor', 'evil\n\x1b[2Jmodel', 0.5, 'now', '2026-06-10T11:30:00Z');
  spend('main', 'claude-opus-5-5', 10, 'old', '2026-01-01T00:00:00Z');
  const text = usageText({ profile: 'personal', session: 'now', usage, now });
  const lines = text.split('\n');
  assert.equal(lines[0], 'OptChat · personal · Usage');
  assert.equal(lines[1], 'This session: $2.50 estimated · 4k tokens · 90% cached');
  assert.equal(lines[2], '  main claude-opus-5-5: $2.00 · 1k out · 90% cached');
  // A model name read from disk can't add lines or send terminal codes.
  assert.equal(lines[3], '  compactor evil [2Jmodel: $0.50 · 1k out · 90% cached');
  assert.equal(lines[5], 'All time: $12.50 estimated · 6k tokens · 90% cached');
  assert.match(lines[4], /^Today: /);
  assert.equal(usageText({ profile: 'p', session: 'none', usage, now }).split('\n')[1], 'This session: none.');
});
