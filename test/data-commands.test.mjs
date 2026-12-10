// `dinobot data where | export | delete | reindex`, index.sqlite and the data formats (R8):
// files validate against docs/schemas (C5), reindex is deterministic, export leaves secrets out,
// delete leaves no orphans, export → delete a bot → reindex → export gives the expected tree (J7),
// and export → delete --all → tar -x → reindex gives the home back.
// node --test test/data-commands.test.mjs   (temp homes under ./.test-tmp-data-commands, never the real HOME)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { after, describe, it } from "node:test";
import { dataCommand, deleteData, deletePlan, exportData, exportPlan, ledgerRows, paths, readJsonl, reindex, summary, writeReadme } from "../lib/data-commands.mjs";
import { loadSchema, validate } from "./json-schema-lite.mjs";

const TMP = join(import.meta.dirname, "..", ".test-tmp-data-commands");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
after(() => rmSync(TMP, { recursive: true, force: true }));

const IMG_SHARED = "a".repeat(64);
const IMG_ADA = "b".repeat(64);
let n = 0;
const put = (p, text = "x", mode = 0o600) => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text, { mode });
};
const jsonl = (rows) => rows.map((r) => `${JSON.stringify(r)}\n`).join("");
const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

/**
 * A migrated home: bots ada and bea, three chats (two ada, one bea) with logs, meta, records, a
 * shared image and one only ada's chat uses, an upload, ledger lines from the daemon and OptChat,
 * a Claude Code transcript, and secrets that must never leave without --with-secrets.
 */
function fakeHome() {
  const home = join(TMP, `h${++n}`);
  const root = join(home, ".dinobot");
  const env = { HOME: home, DINOBOT_HOME: root };
  const P = paths(env, root);
  for (const bot of ["ada", "bea"]) {
    put(join(P.bots, bot, "AGENTS.md"), `# ${bot}\n`);
    put(join(P.bots, bot, "memory", "notes.md"), "remember the milk\n");
    put(join(P.bots, bot, ".bot.json"), JSON.stringify({ chat: { provider: "claude" } }));
    // OptChat keeps the bot's profile outside the data root, in OPTCHAT_HOME (~/.optchat).
    put(join(P.bots, bot, ".optchat-profile"), `${bot}-p\n`);
    put(join(P.optchatHome, "profiles", `${bot}-p`, "AGENTS.md"), `# ${bot} profile\n`);
    put(join(P.optchatHome, "profiles", `${bot}-p`, "auth.json"), '{"key":"k"}');
  }
  put(join(P.bots, "ada", ".credentials.json"), '{"token":"t"}');
  put(join(P.bots, ".cc", "ada", "env.sh"), "export X=1\n");
  put(join(P.bots, ".cc", "ada", "claude-config", "projects", "k", "sess-a1.jsonl"), "{}\n");
  put(join(P.bots, ".cc", "ada", "claude-config", "settings.json"), "{}");
  const chats = [
    { id: "chat-a1", bot: "ada", session: "sess-a1", images: [IMG_SHARED, IMG_ADA], upload: true },
    { id: "chat-a2", bot: "ada", session: "sess-a2", images: [] },
    { id: "chat-b1", bot: "bea", session: "sess-b1", images: [IMG_SHARED] },
  ];
  const ledger = [];
  for (const [i, c] of chats.entries()) {
    const cwd = join(P.bots, c.bot);
    const ts = (s) => `2026-12-0${i + 1}T10:00:0${s}.000Z`;
    const upload = join(P.uploads, `${c.id}-report.pdf`);
    if (c.upload) put(upload, "%PDF");
    put(join(P.agents, "proj", `${c.id}.json`), `${JSON.stringify({ id: c.id, provider: "claude", cwd, title: `Chat ${c.id}`, createdAt: ts(0), persistence: { sessionId: c.session }, config: { model: "m1" } }, null, 2)}\n`);
    put(join(P.chats, c.id, "meta.json"), `${JSON.stringify({ v: 1, id: c.id, title: `Chat ${c.id}`, bot: c.bot, engine: "claude", model: "m1", cwd, sessionId: c.session, createdAt: ts(0) }, null, 2)}\n`);
    put(
      join(P.chats, c.id, "log.jsonl"),
      jsonl([
        {
          v: 1, seq: 1, ts: ts(1), kind: "user", text: `hello from ${c.id}`,
          ...(c.images.length ? { images: c.images.map((id) => ({ id, mimeType: "image/png" })) } : {}),
          ...(c.upload ? { files: [{ fileName: "report.pdf", mimeType: "application/pdf", size: 4, path: upload }] } : {}),
        },
        { v: 1, seq: 2, ts: ts(2), kind: "assistant", text: `a reply about otters in ${c.id}` },
        { v: 1, seq: 3, ts: ts(3), kind: "tool", callId: "t1", name: "Read", status: "completed" },
        { v: 1, seq: 4, ts: ts(4), kind: "turn", status: "completed", session: c.session, usage: { inputTokens: 100, outputTokens: 10, totalCostUsd: 0.5 } },
      ]),
    );
    ledger.push({ v: 1, id: `d-${c.id}`, ts: ts(4), chat: c.id, bot: c.bot, engine: "claude", model: "m1", role: "main", session: c.session, input: 100, output: 10, cacheRead: 0, cacheWrite: 0, costUsd: 0.5, source: "daemon" });
  }
  ledger.push({ v: 1, id: "optchat:k1", ts: "2026-12-01T11:00:00.000Z", chat: "chat-a1", bot: "ada", engine: "pi", model: "m2", role: "compactor", session: "sess-a1", input: 5, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: 0.25, source: "optchat" });
  put(join(P.ledger, "usage-2026-12.jsonl"), jsonl(ledger));
  for (const id of [IMG_SHARED, IMG_ADA]) {
    put(join(P.chatImages, `${id}.png`), `img ${id}`);
    put(join(P.chatImages, "thumbs", `${id}-256.jpg`), "thumb");
  }
  put(join(P.schedules, "s1.json"), "{}");
  put(P.config, '{"retention":{"mediaDays":90}}');
  put(P.daemonConfig, '{"relay":{"password":"pw"}}');
  put(P.envFile, "PASEO_PASSWORD=pw\n");
  put(join(P.secrets, "relay.key"), "k");
  return { home, root, env, P };
}

/** Every file under root (relative path → sha256 or link target), minus what is not data. */
function tree(root, skip = /^(index\.sqlite|README\.md|exports|cache)(\/|$)/) {
  const out = {};
  const walk = (rel) => {
    for (const d of readdirSync(join(root, rel), { withFileTypes: true })) {
      const r = rel ? join(rel, d.name) : d.name;
      if (skip.test(r)) continue;
      if (d.isDirectory()) walk(r);
      else out[r] = d.isSymbolicLink() ? `-> ${readlinkSync(join(root, r))}` : sha(join(root, r));
    }
  };
  walk("");
  return out;
}

/** The files in an archive (directories left out). */
function tarList(file) {
  const r = spawnSync("tar", ["-tzf", file], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.split("\n").filter((l) => l && !l.endsWith("/")).sort();
}
function tarRead(file, member) {
  const r = spawnSync("tar", ["-xzOf", file, member], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

const quiet = () => {};
const at = (d) => new Date(Date.UTC(2026, 11, 4, 12, 0, d));

describe("data formats (C5)", () => {
  it("chat logs, meta, ledger lines and the export manifest validate against docs/schemas", () => {
    const { P } = fakeHome();
    const logSchema = loadSchema("chat-log-line");
    const metaSchema = loadSchema("chat-meta");
    const ledgerSchema = loadSchema("ledger-line");
    for (const id of readdirSync(P.chats)) {
      for (const row of readJsonl(join(P.chats, id, "log.jsonl")).rows) assert.deepEqual(validate(logSchema, row), [], id);
      assert.deepEqual(validate(metaSchema, JSON.parse(readFileSync(join(P.chats, id, "meta.json"), "utf8"))), []);
    }
    for (const row of ledgerRows(P)) assert.deepEqual(validate(ledgerSchema, row), [], row.id);
    const e = exportData(P, { bot: "ada", now: at(1) });
    const manifest = JSON.parse(tarRead(e.file, "export-manifest.json"));
    assert.deepEqual(validate(loadSchema("export-manifest"), manifest), []);
    // The checker does reject: a wrong kind and a missing field.
    assert.equal(validate(logSchema, { v: 1, seq: 1, ts: "2026-12-04T00:00:00Z", kind: "shout" }).length, 1);
    assert.equal(validate(logSchema, { v: 1, seq: 1, ts: "2026-12-04T00:00:00Z", kind: "user" }).length, 1);
  });

  it("a last line cut short by a crash is skipped, a bad line is counted", () => {
    const { P } = fakeHome();
    const f = join(P.chats, "chat-a2", "log.jsonl");
    writeFileSync(f, `${readFileSync(f, "utf8")}not json\n{"v":1,"seq":9,"ki`);
    const r = readJsonl(f);
    assert.equal(r.rows.length, 4);
    assert.equal(r.bad, 1);
    assert.equal(r.partial, true);
  });

  it("the data root's README.md explains the layout and the formats, and is rewritten only when it changes", () => {
    const { P } = fakeHome();
    assert.equal(writeReadme(P, "dinobot"), true);
    assert.equal(writeReadme(P, "dinobot"), false);
    const text = readFileSync(P.readme, "utf8");
    for (const s of ["data/chats/<id>/log.jsonl", "data/ledger/usage-<yyyy-mm>.jsonl", "index.sqlite", "dinobot data export", "--with-secrets"]) assert.ok(text.includes(s), s);
  });
});

describe("index.sqlite", () => {
  it("reindex is deterministic, and deleting the index loses nothing", async () => {
    const { P } = fakeHome();
    const counts = await reindex(P);
    assert.deepEqual(counts, { bots: 2, chats: 3, messages: 6, media: 4, usage: 4, bad: 0 });
    const first = sha(P.index);
    await reindex(P);
    assert.equal(sha(P.index), first, "same files, same bytes");
    rmSync(P.index);
    await reindex(P);
    assert.equal(sha(P.index), first, "rebuilt from the files alone");
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(P.index, { readOnly: true });
    try {
      assert.deepEqual(db.prepare("SELECT chat FROM messages WHERE messages MATCH 'otters' ORDER BY chat").all().map((r) => r.chat), ["chat-a1", "chat-a2", "chat-b1"]);
      assert.deepEqual(db.prepare("SELECT bot, engine, cost_usd FROM usage_by_bot ORDER BY bot, engine").all().map((r) => [r.bot, r.engine, r.cost_usd]), [["ada", "claude", 1], ["ada", "pi", 0.25], ["bea", "claude", 0.5]]);
      assert.equal(db.prepare("SELECT count(*) AS n FROM sidebar").get().n, 3);
    } finally {
      db.close();
    }
  });
});

describe("dinobot data export", () => {
  it("one archive of everything, with a manifest, and no secrets unless --with-secrets", () => {
    const { P } = fakeHome();
    const e = exportData(P, { now: at(2) });
    assert.match(e.file, /exports\/dinobot-export-20261204-120002\.tar\.gz$/);
    const files = tarList(e.file);
    for (const want of ["export-manifest.json", "README.md", "data/bots/ada/AGENTS.md", "data/chats/chat-b1/log.jsonl", "data/ledger/usage-2026-12.jsonl", `paseo/chat-images/${IMG_ADA}.png`, "paseo/uploads/chat-a1-report.pdf", "paseo/agents/proj/chat-a1.json", "paseo/schedules/s1.json", "config.json"]) {
      assert.ok(files.includes(want), want);
    }
    for (const secret of ["data/bots/ada/.credentials.json", "data/bots/.cc/ada/env.sh", "daemon.env", "secrets/relay.key", "paseo/config.json"]) {
      assert.ok(!files.includes(secret), `${secret} must stay out`);
    }
    const manifest = JSON.parse(tarRead(e.file, "export-manifest.json"));
    assert.deepEqual(manifest.files.map((f) => f.path).sort(), files.filter((f) => f !== "export-manifest.json" && f !== "README.md"));
    assert.equal(manifest.files.find((f) => f.path === "config.json").sha256, sha(P.config));
    assert.deepEqual(manifest.skipped.map((s) => s.path).sort(), ["data/bots/.cc/ada/env.sh", "data/bots/ada/.credentials.json", "optchat/profiles/ada-p/auth.json", "optchat/profiles/bea-p/auth.json", "paseo/config.json"]);

    const withSecrets = tarList(exportData(P, { withSecrets: true, now: at(3) }).file);
    for (const secret of ["data/bots/ada/.credentials.json", "daemon.env", "secrets/relay.key", "paseo/config.json", "optchat/profiles/ada-p/auth.json"]) assert.ok(withSecrets.includes(secret), secret);
  });

  it("one bot: its folder, chats, records, media and ledger lines, nothing of the other bot", () => {
    const { P } = fakeHome();
    const files = tarList(exportData(P, { bot: "ada", now: at(4) }).file);
    assert.ok(files.includes("data/chats/chat-a1/log.jsonl") && files.includes("data/chats/chat-a2/meta.json"));
    assert.ok(files.includes(`paseo/chat-images/${IMG_SHARED}.png`) && files.includes(`paseo/chat-images/thumbs/${IMG_ADA}-256.jpg`));
    assert.ok(files.includes("data/bots/.cc/ada/claude-config/projects/k/sess-a1.jsonl"));
    assert.ok(!files.some((f) => f.includes("bea") || f.includes("chat-b1")), "nothing of bea");
    assert.ok(!files.includes("data/ledger/usage-2026-12.jsonl"), "the month file holds every bot's lines");
    assert.ok(files.includes("optchat/profiles/ada-p/AGENTS.md"), "its OptChat profile");
    assert.ok(!files.includes("optchat/profiles/ada-p/auth.json"), "not the profile's secrets");
    const e = exportData(P, { bot: "ada", now: at(5) });
    const lines = tarRead(e.file, "data/ledger/usage-2026-12.ada.jsonl").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.id), ["d-chat-a1", "d-chat-a2", "optchat:k1"]);
    assert.throws(() => exportPlan(P, { bot: "nobody" }), /No bot called nobody/);
  });
});

describe("dinobot data delete", () => {
  it("--bot leaves no orphans: no chat, record, transcript, ledger line, index row or unshared media of it", async () => {
    const { P, env } = fakeHome();
    const plan = deletePlan(P, { bot: "ada" }, env);
    assert.deepEqual(plan.chats, ["chat-a1", "chat-a2"]);
    const r = await deleteData(P, { bot: "ada" }, { env });
    assert.equal(r.ledgerLines, 3);
    for (const gone of [join(P.bots, "ada"), join(P.bots, ".cc", "ada"), join(P.chats, "chat-a1"), join(P.agents, "proj", "chat-a2.json"), join(P.chatImages, `${IMG_ADA}.png`), join(P.chatImages, "thumbs", `${IMG_ADA}-256.jpg`), join(P.uploads, "chat-a1-report.pdf")]) {
      assert.ok(!existsSync(gone), `${gone} should be gone`);
    }
    assert.ok(existsSync(join(P.chatImages, `${IMG_SHARED}.png`)), "bea's chat still shows the shared image");
    assert.ok(!existsSync(join(P.optchatHome, "profiles", "ada-p")) && existsSync(join(P.optchatHome, "profiles", "bea-p")), "its OptChat profile only");
    assert.deepEqual(ledgerRows(P).map((l) => l.bot), ["bea"]);
    // Every remaining reference resolves: chats to bots, media rows to files.
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(P.index, { readOnly: true });
    try {
      assert.deepEqual(db.prepare("SELECT DISTINCT bot FROM chats").all().map((x) => x.bot), ["bea"]);
      for (const m of db.prepare("SELECT id FROM media WHERE kind = 'image'").all()) assert.ok(existsSync(join(P.chatImages, `${m.id}.png`)));
      assert.equal(db.prepare("SELECT count(*) AS n FROM usage WHERE bot = 'ada'").get().n, 0);
    } finally {
      db.close();
    }
  });

  it("--bot erases its pi and OptChat sessions (by session id and by the session's folder) and nothing else", async () => {
    const h = fakeHome();
    // pi's folder comes from daemon.env (setup writes engines.pi.dir there), not a fixed path.
    const piDir = join(h.root, "pi-custom");
    put(h.P.envFile, `PASEO_PASSWORD=pw\nPI_CODING_AGENT_DIR=${piDir}\n`);
    put(join(h.P.bots, "adam", "AGENTS.md"), "# adam\n");
    const P = paths(h.env, h.root);
    assert.equal(P.piSessions, join(piDir, "sessions"));
    const session = (key, file, cwd, id) => {
      const p = join(piDir, "sessions", key, file);
      put(p, jsonl([{ type: "session", version: 3, id, cwd }, { type: "message", text: "hi" }]));
      return p;
    };
    // An OptChat chat of ada with a daemon record, a worker session in ada's folder without one.
    put(join(P.agents, "proj", "chat-a3.json"), JSON.stringify({ id: "chat-a3", provider: "optchat", cwd: join(P.bots, "ada"), persistence: { sessionId: "pi-s1" } }));
    const ada1 = session("--ada--", "2026-12-01T10-00-00-000Z_pi-s1.jsonl", join(P.bots, "ada"), "pi-s1");
    const adaWorker = session("--ada-research-w1--", "2026-12-02T10-00-00-000Z_pi-w1.jsonl", join(P.bots, "ada", "research", "w1"), "pi-w1");
    // Kept: bea's, adam's (a session id that merely starts with ada's), and one outside the bots.
    const bea = session("--bea--", "2026-12-01T10-00-00-000Z_pi-b1.jsonl", join(P.bots, "bea"), "pi-b1");
    const adam = session("--adam--", "2026-12-01T10-00-00-000Z_pi-s10.jsonl", join(P.bots, "adam"), "pi-s10");
    const other = session("--elsewhere--", "2026-12-01T10-00-00-000Z_pi-o1.jsonl", join(h.home, "code"), "pi-o1");
    const plan = deletePlan(P, { bot: "ada" });
    assert.ok(plan.chats.includes("chat-a3"));
    assert.ok(plan.paths.includes(ada1) && plan.paths.includes(adaWorker), plan.paths.join("\n"));
    const ex = exportPlan(P, { bot: "ada" });
    assert.ok(ex.files.includes(relative(h.root, ada1)) && !ex.files.includes(relative(h.root, bea)), "one-bot export carries its pi sessions only");
    await deleteData(P, { bot: "ada" });
    for (const gone of [ada1, adaWorker, join(P.agents, "proj", "chat-a3.json")]) assert.ok(!existsSync(gone), `${gone} should be gone`);
    for (const kept of [bea, adam, other, join(P.bots, "adam", "AGENTS.md"), join(P.bots, "bea", "AGENTS.md")]) assert.ok(existsSync(kept), `${kept} should stay`);
    assert.deepEqual(summary(P).bots, ["adam", "bea"]);
  });

  it("--chat erases one chat; --all erases the data and keeps config and secrets", async () => {
    const { P, env } = fakeHome();
    await deleteData(P, { chat: "chat-a2" }, { env });
    assert.ok(!existsSync(join(P.chats, "chat-a2")) && existsSync(join(P.chats, "chat-a1")));
    assert.deepEqual(ledgerRows(P).map((l) => l.chat), ["chat-a1", "chat-b1", "chat-a1"]);
    await deleteData(P, { all: true }, { env });
    assert.deepEqual(readdirSync(P.bots), []);
    for (const kept of [P.config, P.daemonConfig, P.envFile, join(P.secrets, "relay.key")]) assert.ok(existsSync(kept), kept);
    for (const gone of [P.chats, P.ledger, P.agents, P.chatImages, P.uploads]) assert.ok(!existsSync(gone), gone);
  });

  it("asks first, and refuses while the daemon runs", async () => {
    const { P, env, root } = fakeHome();
    const out = [];
    const no = await dataCommand({ root }, { _: ["data", "delete"], bot: "ada" }, { env, print: (s) => out.push(s), ask: async () => "nope" });
    assert.equal(no.ok, false);
    assert.equal(out.at(-1), "Nothing deleted.");
    assert.ok(existsSync(join(P.bots, "ada")));
    put(join(P.paseoHome, "paseo.pid"), JSON.stringify({ pid: process.pid }));
    const busy = await dataCommand({ root }, { _: ["data", "delete"], bot: "ada" }, { env, print: quiet, ask: async () => "ada" });
    assert.equal(busy.ok, false);
    rmSync(join(P.paseoHome, "paseo.pid"));
    const yes = await dataCommand({ root }, { _: ["data", "delete"], bot: "ada" }, { env, print: quiet, ask: async () => "ada" });
    assert.equal(yes.ok, true);
    assert.ok(!existsSync(join(P.bots, "ada")));
  });
});

describe("journeys", () => {
  it("J7: export → delete a bot → reindex → export matches the expected tree", async () => {
    const { P, env, root } = fakeHome();
    const before = tarList(exportData(P, { now: at(6) }).file);
    await deleteData(P, { bot: "ada" }, { env });
    await dataCommand({ root }, { _: ["data", "reindex"] }, { env, print: quiet });
    const e2 = exportData(P, { now: at(7) });
    const afterList = tarList(e2.file);
    const adas = (f) => /(^|\/)(ada|ada-p|chat-a[12])(\/|\.json$|-report)/.test(f) || f.includes(IMG_ADA);
    assert.deepEqual(afterList, before.filter((f) => !adas(f)));
    assert.deepEqual(
      tarRead(e2.file, "data/ledger/usage-2026-12.jsonl").trim().split("\n").map((l) => JSON.parse(l).id),
      ["d-chat-b1"],
    );
    assert.deepEqual(summary(P).bots, ["bea"]);
  });

  it("round trip on a copy: export → delete --all → tar -x by hand → reindex gives the same files and index", async () => {
    const { home, P, env } = fakeHome();
    await reindex(P);
    const copyHome = `${home}-copy`;
    cpSync(home, copyHome, { recursive: true, verbatimSymlinks: true });
    const root = join(copyHome, ".dinobot");
    const C = paths({ ...env, HOME: copyHome, DINOBOT_HOME: root }, root);
    const original = tree(C.root);
    const profilesBefore = tree(C.optchatHome);
    const indexBefore = sha(C.index);
    const e = exportData(C, { withSecrets: true, now: at(8) });
    await deleteData(C, { all: true }, { env: { HOME: copyHome } });
    assert.notDeepEqual(tree(C.root), original);
    const x = spawnSync("tar", ["-xzf", e.file, "-C", C.root], { encoding: "utf8" });
    assert.equal(x.status, 0, x.stderr);
    rmSync(join(C.root, "export-manifest.json"));
    assert.ok(!existsSync(join(C.optchatHome, "profiles", "ada-p")), "delete --all took the OptChat profiles");
    // The archive's optchat/ folder goes back to OPTCHAT_HOME (the archive README says so).
    cpSync(join(C.root, "optchat"), C.optchatHome, { recursive: true });
    rmSync(join(C.root, "optchat"), { recursive: true });
    await reindex(C);
    assert.deepEqual(tree(C.root), original);
    assert.deepEqual(tree(C.optchatHome), profilesBefore);
    assert.equal(sha(C.index), indexBefore);
    assert.ok(existsSync(join(home, ".dinobot", "data", "bots", "ada")), "the original home is untouched");
  });

  it("a one-bot export restores into a home without that bot, ledger lines included", async () => {
    const { P, env } = fakeHome();
    await reindex(P);
    const usageBefore = ledgerRows(P).length;
    const e = exportData(P, { bot: "ada", now: at(9) });
    await deleteData(P, { bot: "ada" }, { env });
    const x = spawnSync("tar", ["-xzf", e.file, "-C", P.root, "--exclude", "README.md", "--exclude", "export-manifest.json"], { encoding: "utf8" });
    assert.equal(x.status, 0, x.stderr);
    const counts = await reindex(P);
    assert.equal(counts.usage, usageBefore);
    assert.equal(counts.chats, 3);
    assert.ok(lstatSync(join(P.ledger, "usage-2026-12.ada.jsonl")).isFile());
    assert.equal(relative(P.root, join(P.bots, "ada")), "data/bots/ada");
  });
});
