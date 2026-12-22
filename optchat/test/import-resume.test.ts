import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Compressor } from '../src/memory.ts';
import { CompactorError } from '../src/provider-error.ts';
import {
  backgroundDir,
  backgroundRunner,
  backgroundState,
  finishBackground,
  importStep,
  runBackground,
  startBackground,
} from '../src/import/auto.ts';
import type { ImportedEntry } from '../src/import/job.ts';

const TMP = resolve(import.meta.dirname, '../../.test-tmp-optchat-import-resume');
mkdirSync(TMP, { recursive: true });
after(() => rmSync(TMP, { recursive: true, force: true }));

const imported = (n: number): ImportedEntry[] =>
  Array.from({ length: n }, (_, i) => ({
    kind: 'user' as const,
    text: `message ${i} ` + 'word '.repeat(300),
    date: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    receipt: `import:codex:c:${i}`,
    origin: { source: 'codex', conversation: 'c', message: String(i), title: 't' },
  }));
const staged = (go = true) => {
  const dir = mkdtempSync(join(TMP, 'p-'));
  assert.ok(startBackground(dir, imported(12), { go }));
  return dir;
};
const lock = (dir: string) => join(backgroundDir(dir), 'runner.lock');
const HOUR = 3_600_000;
const signal = () => new AbortController().signal;
const work: Compressor = async input => `line ${input.part!.l}/${input.part!.i}`;
const busy: Compressor = async () => {
  throw new CompactorError('429 rate_limit_error', 429);
};
const broke: Compressor = async () => {
  throw new CompactorError('402 {"error":{"message":"Insufficient credits","code":402}}', 402);
};

test('staged to go is running for the owner to start; staged by hand stays paused', () => {
  assert.equal(backgroundState(staged(true))!.status, 'running');
  assert.equal(backgroundState(staged(false))!.status, 'paused');
});

test('a rate limit without a reset time waits longer each time, up to hours, and starts over after progress', async () => {
  const dir = staged();
  let now = Date.UTC(2026, 11, 1);
  const waits: number[] = [];
  for (let k = 0; k < 6; k++) {
    await runBackground(dir, busy, signal(), undefined, { now: () => now });
    const wait = Date.parse(backgroundState(dir)!.resumeAfter!) - now;
    waits.push(wait / HOUR);
    now += wait;
  }
  assert.deepEqual(waits, [0.5, 1, 2, 4, 6, 6]);
  let calls = 0;
  const some: Compressor = async (input, s) => (++calls <= 3 ? work(input, s) : busy(input, s));
  await runBackground(dir, some, signal(), undefined, { now: () => now });
  assert.equal(Date.parse(backgroundState(dir)!.resumeAfter!) - now, HOUR / 2);
});

test('no credits: the owner is told to wait 15, 30, then 60 minutes; by hand it can run at once', async () => {
  const dir = staged();
  const now = Date.UTC(2026, 11, 1);
  const waits: number[] = [];
  for (let k = 0; k < 4; k++) {
    assert.equal((await runBackground(dir, broke, signal(), undefined, { now: () => now })).status, 'out-of-credits');
    waits.push((Date.parse(backgroundState(dir)!.retryAt!) - now) / 60_000);
  }
  assert.deepEqual(waits, [15, 30, 60, 60]);
  assert.deepEqual(await runBackground(dir, work, signal(), undefined, { now: () => now }), { status: 'ready' });
  const state = backgroundState(dir)!;
  assert.deepEqual([state.retryAt, state.tries, state.reason], [undefined, undefined, undefined]);
});

test('after a limit one call decides whether to go on', async () => {
  const dir = staged();
  await runBackground(dir, broke, signal());
  let calls = 0;
  await runBackground(
    dir,
    async (input, s) => {
      calls++;
      await new Promise(r => setImmediate(r));
      return broke(input, s);
    },
    signal(),
  );
  assert.equal(calls, 1);
});

test('SIGTERM (the computer or the daemon going down) leaves the import running for its owner; Ctrl-C pauses it', async () => {
  for (const [reason, status] of [
    ['interrupted', 'running'],
    [undefined, 'paused'],
  ] as const) {
    const dir = staged();
    const controller = new AbortController();
    await runBackground(
      dir,
      async (input, s) => {
        controller.abort(reason);
        return work(input, s);
      },
      controller.signal,
    );
    assert.equal(backgroundState(dir)!.status, status);
  }
});

test('the runner lock: a dead pid or a reused one is taken over, a live one is not', async () => {
  const dir = staged();
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  writeFileSync(lock(dir), String(gone));
  assert.equal(backgroundRunner(dir), undefined);
  writeFileSync(lock(dir), `${process.pid} another-start-time`);
  assert.equal(backgroundRunner(dir), undefined, 'the pid is another process now');
  writeFileSync(lock(dir), String(process.pid));
  assert.equal(backgroundRunner(dir), process.pid);
  await assert.rejects(runBackground(dir, work, signal()), /Another import runner/);
  writeFileSync(lock(dir), String(gone));
  assert.equal((await runBackground(dir, work, signal())).status, 'ready');
  assert.ok(!existsSync(lock(dir)));
});

test('an owner run started just before a pause does nothing', async () => {
  const dir = staged();
  await importStep(dir, 'pause');
  let calls = 0;
  const count: Compressor = async (input, s) => (calls++, work(input, s));
  assert.equal((await runBackground(dir, count, signal(), undefined, { auto: true })).status, 'paused');
  assert.equal(calls, 0);
  assert.equal(backgroundState(dir)!.status, 'paused');
});

/** A runner in its own process whose model calls never answer, and that ends only when it is stopped. */
async function liveRunner(dir: string, stubborn = false) {
  const url = pathToFileURL(resolve(import.meta.dirname, '../src/import/auto.ts')).href;
  const code = `
    import { runBackground } from ${JSON.stringify(url)};
    const c = new AbortController();
    process.on('SIGINT', () => ${stubborn} || c.abort());
    setInterval(() => {}, 1000);
    const hang = (input, s) => new Promise((_, no) => { console.log('calling'); s.addEventListener('abort', () => no(new Error('aborted'))); });
    await runBackground(${JSON.stringify(dir)}, hang, c.signal);
    process.exit(0);`;
  const child = spawn(process.execPath, ['--experimental-transform-types', '--no-warnings', '--input-type=module', '-e', code], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = new Promise<void>(r => child.once('exit', () => r()));
  await new Promise(r => child.stdout.once('data', r));
  return { child, exited };
}

test('pause, resume and discard work while a runner is alive', { timeout: 60_000 }, async () => {
  const dir = staged();
  const first = await liveRunner(dir);
  assert.equal(backgroundRunner(dir), first.child.pid);
  assert.match(await importStep(dir, 'pause'), /paused/i);
  await first.exited;
  assert.equal(backgroundState(dir)!.status, 'paused');
  assert.match(await importStep(dir, 'resume'), /carries on/);
  assert.equal(backgroundState(dir)!.status, 'running');
  const second = await liveRunner(dir);
  assert.match(await importStep(dir, 'discard'), /unchanged/);
  await second.exited;
  assert.ok(!existsSync(backgroundDir(dir)));
});

test('a runner that ignores the stop is ended', { timeout: 60_000 }, async () => {
  const dir = staged();
  const runner = await liveRunner(dir, true);
  await importStep(dir, 'pause', { waitMs: 300 });
  await runner.exited;
  assert.equal(backgroundState(dir)!.status, 'paused');
});

test('the status says what happens next; a failed import says why and can be tried again', async () => {
  const dir = staged();
  await runBackground(dir, broke, signal());
  assert.match(await importStep(dir, 'status'), /out of credits[^]*tries again by itself/i);
  assert.doesNotMatch(await importStep(dir, 'status'), /run again|cli\.ts/);
  const file = join(backgroundDir(dir), 'state.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), status: 'failed', reason: 'disk full' }));
  assert.match(await importStep(dir, 'status'), /failed[^]*disk full[^]*import resume/);
  await importStep(dir, 'resume');
  await runBackground(dir, work, signal(), undefined, { auto: true });
  assert.match(await importStep(dir, 'status'), /built/);
  await assert.rejects(importStep(dir, 'pause'), /built/);
  assert.equal(finishBackground(dir).added, 12);
  await assert.rejects(importStep(dir, 'resume'), /No background import/);
});
