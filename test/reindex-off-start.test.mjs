// W09a: the bots-tree reindex is off the daemon's start path. The real `paseo` wrapper
// (lib/config.mjs writeWrappers) runs `dinobot data migrate --on-start` and then the daemon; here
// the daemon is a stub that listens and says whether index.sqlite exists yet. On a generated data
// root with 50k bots files: the daemon listens without waiting for the index, the background
// index is byte for byte a full reindex, deleting index.sqlite loses nothing, and a bot memory
// write made while the background reindex runs is indexed.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { writeWrappers } from "../lib/config.mjs";
import { paths, reindex } from "../lib/data-commands.mjs";
import { layout } from "../lib/util.mjs";
import { makeBotsTree } from "./fixtures/bots-tree.mjs";

const ROOT = join(import.meta.dirname, "..");
const TMP = join(ROOT, ".test-tmp-reindex-off-start");
after(() => rmSync(TMP, { recursive: true, force: true }));

/** Start to listening on the 50k fixture, wrapper spawn to the stub's line (ms). Before W09a the
 * wrapper waited for the whole reindex (about 0.44 s for `data migrate --on-start` on an idle
 * host, 0.1 s of it without the reindex). Generous: it catches the walk coming back on a loaded
 * host, not a few ms. */
const LISTEN_BUDGET_MS = 3000;

const STUB_DAEMON = `import { existsSync } from "node:fs";
import { createServer } from "node:net";
const s = createServer();
s.listen(0, "127.0.0.1", () => {
  process.stdout.write(\`LISTENING \${JSON.stringify({ index: existsSync(process.env.STUB_INDEX) })}\\n\`);
  s.close();
});
`;

const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");

/** An installed layout whose installer is this repo's lib/ and whose daemon is the stub. */
function install() {
  rmSync(TMP, { recursive: true, force: true });
  const home = join(TMP, "home");
  const L = layout({ HOME: home });
  mkdirSync(join(L.app, "node", "bin"), { recursive: true });
  symlinkSync(process.execPath, L.node);
  mkdirSync(join(L.app, "installer"), { recursive: true });
  symlinkSync(join(ROOT, "lib"), join(L.app, "installer", "lib"));
  mkdirSync(join(L.app, "daemon", "bin"), { recursive: true });
  writeFileSync(join(L.app, "daemon", "bin", "paseo"), STUB_DAEMON);
  writeWrappers(L);
  const { files } = makeBotsTree(L.root, { files: 50_000 });
  assert.equal(files, 50_000);
  return { home, L, P: paths({ HOME: home }, L.root) };
}

/**
 * `paseo daemon run` through the real wrapper. Resolves at the stub's LISTENING line with the
 * time it took, then at the background reindex's line (`done`), with `onListen` run in between.
 */
function start({ home, L, P }, { onIndex = null } = {}) {
  const t0 = performance.now();
  const env = { PATH: process.env.PATH, HOME: home, STUB_INDEX: P.index };
  const child = spawn("sh", [join(L.bin, "paseo"), "daemon", "run"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let listened = null;
  let watching = null;
  const listening = new Promise((res) => {
    listened = res;
  });
  if (onIndex) {
    // The moment the first build's index is renamed in: the background reindex is now reading the
    // files again to see whether they changed under it.
    watching = (async () => {
      while (!existsSync(P.index)) await new Promise((r) => setImmediate(r));
      onIndex();
    })();
  }
  const done = new Promise((res, rej) => {
    child.stdout.on("data", (d) => {
      out += d;
      const m = /^LISTENING (.*)$/m.exec(out);
      if (m && listened) {
        listened({ ms: performance.now() - t0, ...JSON.parse(m[1]) });
        listened = null;
      }
    });
    child.stderr.on("data", (d) => {
      out += d;
    });
    // stdout closes when both the daemon and the detached reindex (which shares it) are done.
    child.stdout.on("close", async () => {
      await watching;
      const line = /^index rebuilt: .*$/m.exec(out)?.[0];
      if (!line) rej(new Error(`no "index rebuilt" line:\n${out}`));
      else res(line);
    });
  });
  return { listening, done };
}

describe("reindex off the start path (50k bots files)", () => {
  let I;
  before(() => {
    I = install();
  });

  it("the daemon listens before the index is built; the background index equals a full reindex byte for byte", async () => {
    const { listening, done } = start(I);
    const l = await listening;
    process.stdout.write(`# start to listening, 50k bots files: ${Math.round(l.ms)} ms\n`);
    assert.equal(l.index, false, "the daemon started without waiting for index.sqlite");
    assert.ok(l.ms < LISTEN_BUDGET_MS, `start to listening ${Math.round(l.ms)} ms (budget ${LISTEN_BUDGET_MS})`);
    assert.match(await done, /12 bots/);
    const background = sha(I.P.index);
    await reindex(I.P);
    assert.equal(sha(I.P.index), background, "background index = full reindex");
  });

  it("deleting index.sqlite and starting rebuilds it, nothing lost", async () => {
    const full = sha(I.P.index);
    rmSync(I.P.index);
    const { listening, done } = start(I);
    await listening;
    await done;
    assert.equal(sha(I.P.index), full);
  });

  it("a bot memory write made during the background reindex is indexed", async () => {
    rmSync(I.P.index);
    // The last bot's last folder: the re-read after the first build reaches it last.
    const note = join(I.P.botsRoot, "bot-11", "sessions", "zz-new", "memory-note.md");
    const { DatabaseSync } = await import("node:sqlite");
    const botRow = () => {
      const db = new DatabaseSync(I.P.index, { readOnly: true });
      try {
        return db.prepare("SELECT files, bytes FROM bots WHERE name = 'bot-11'").get();
      } finally {
        db.close();
      }
    };
    await reindex(I.P);
    const was = botRow();
    rmSync(I.P.index);
    let wrote = false;
    const { listening, done } = start(I, {
      onIndex: () => {
        mkdirSync(join(note, ".."), { recursive: true });
        writeFileSync(note, "a memory written mid-reindex\n");
        wrote = true;
      },
    });
    await listening;
    await done;
    assert.ok(wrote);
    assert.deepEqual({ ...botRow() }, { files: was.files + 1, bytes: was.bytes + 29 });
    const background = sha(I.P.index);
    await reindex(I.P);
    assert.equal(sha(I.P.index), background, "still byte for byte a full reindex");
  });
});
