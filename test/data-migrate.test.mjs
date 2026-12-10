// DINOBOT_HOME data layout: the one resolver (lib/data-root.mjs and its plugin copy), `dinobot data migrate`
// (twice: no change the second time), --undo (the old layout byte for byte), log rotation, media retention,
// and a plain uninstall keeping data/.
// node --test test/data-migrate.test.mjs   (temp HOMEs under ./.test-tmp-data-migrate, never the real HOME)
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { after, describe, it } from "node:test";
import { botsRoot, dataPaths, SECRET_FILES, secretFile } from "../lib/data-root.mjs";
import { claudeKey, dataCommand, migrate, migrateSecrets, migrationStatus, onStart, pruneMedia, rotateLogs, undoMigration, undoSecrets } from "../lib/data-migrate.mjs";
import { pairingIdentity } from "../lib/pairing-identity.mjs";
import { uninstallTargets } from "../lib/uninstall.mjs";
import { layout } from "../lib/util.mjs";

const TMP = join(import.meta.dirname, "..", ".test-tmp-data-migrate");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
after(() => rmSync(TMP, { recursive: true, force: true }));

let n = 0;
const put = (p, text = "x", mode = 0o600) => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text, { mode });
};

/** A home as a real install has it before the migration: three bots, memories, avatars, images, records. */
export function fakeHome() {
  const home = join(TMP, `h${++n}`);
  const env = { HOME: home };
  const L = layout(env);
  const bots = join(home, "bots");
  for (const bot of ["luna", "rex", "pip"]) {
    put(join(bots, bot, ".optchat-profile"), `${bot}\n`);
    put(join(bots, bot, ".bot.json"), JSON.stringify({ chat: { provider: "optchat/anthropic/m" } }));
    put(join(bots, bot, "notes.md"), `# ${bot}\nremember the milk\n`);
    put(join(bots, bot, "avatar.json"), '{"shape":"round"}');
    put(join(bots, bot, "avatar.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    put(join(bots, bot, ".agents", "skills", "s1", "SKILL.md"), "skill");
    const projects = join(bots, ".cc", bot, "claude-config", "projects");
    put(join(projects, claudeKey(join(bots, bot)), "s1.jsonl"), `{"cwd":"${join(bots, bot)}"}\n`);
    put(join(projects, claudeKey(join(bots, bot, "research", "w1")), "s2.jsonl"), "{}\n");
    put(join(projects, "other-project", "s3.jsonl"), "{}\n");
    put(join(bots, ".cc", bot, "env.sh"), `export CLAUDE_CONFIG_DIR=${join(bots, ".cc", bot, "claude-config")}\n`);
    put(join(L.paseoHome, "agents", "proj", `${bot}.json`), `${JSON.stringify({ id: bot, cwd: join(bots, bot), title: `${bots}x is not a path` }, null, 2)}\n`);
  }
  symlinkSync("luna", join(bots, "luna-alias"));
  put(join(bots, "luna-runs", "mail", "out.txt"), "run");
  put(join(bots, ".settings.json"), '{"user":{"name":"U"}}', 0o644);
  put(join(bots, ".home.json"), "{}");
  put(join(bots, ".trash", "old", "notes.md"), "gone");
  put(join(L.paseoHome, "agents", "proj", "room.json"), JSON.stringify({ id: "room", cwd: join(home, ".local", "state", "bot-rooms", "r") }));
  put(join(L.paseoHome, "projects", "projects.json"), JSON.stringify([{ root: join(bots, "luna") }, { root: bots }]));
  put(join(L.paseoHome, "schedules", "a1.json"), JSON.stringify({ target: { config: { cwd: join(bots, "luna-runs", "mail") } } }));
  put(join(L.paseoHome, "chat-images", `${"a".repeat(64)}.png`), "img");
  put(join(L.paseoHome, "chat-images", "thumbs", `${"a".repeat(64)}.json`), "{}");
  put(join(L.paseoHome, "config.json"), "{}");
  put(join(L.paseoHome, "daemon-keypair.json"), "{}");
  put(L.envFile, `HOME=${home}\nPASEO_BOTS_ROOT=${bots}\nPASEO_PASSWORD=pw\n`);
  return { home, env, L, bots };
}

/** Every path under `dir` (no symlink followed) with its kind, mode and content hash or link target. */
function snapshot(dir) {
  const out = {};
  const walk = (p) => {
    const st = lstatSync(p);
    const key = relative(dir, p) || ".";
    if (st.isSymbolicLink()) out[key] = `link ${readlinkSync(p)}`;
    else if (st.isDirectory()) {
      out[key] = `dir ${(st.mode & 0o777).toString(8)}`;
      for (const c of readdirSync(p).sort()) walk(join(p, c));
    } else out[key] = `file ${(st.mode & 0o777).toString(8)} ${createHash("sha256").update(readFileSync(p)).digest("hex").slice(0, 12)}`;
  };
  walk(dir);
  return out;
}

describe("data-root: one resolver", () => {
  it("the plugin's copy is byte-identical", () => {
    const a = readFileSync(join(import.meta.dirname, "..", "lib", "data-root.mjs"), "utf8");
    const b = readFileSync(join(import.meta.dirname, "..", "plugins", "bots", "server", "data-root.mjs"), "utf8");
    assert.equal(b, a, "plugins/bots/server/data-root.mjs drifted from lib/data-root.mjs: copy it again");
  });

  it("bots root: data/bots by default, ~/bots before the migration, PASEO_BOTS_ROOT (real path) wins", () => {
    const home = join(TMP, `r${++n}`);
    mkdirSync(home, { recursive: true });
    const P = dataPaths({ HOME: home });
    assert.equal(P.root, join(home, ".dinobot"));
    assert.equal(botsRoot({ HOME: home }), join(home, ".dinobot", "data", "bots"));
    mkdirSync(join(home, "bots"));
    assert.equal(botsRoot({ HOME: home }), join(home, "bots"), "not migrated yet");
    assert.equal(botsRoot({ HOME: home, DINOBOT_HOME: join(home, "dh") }), join(home, "bots"));
    mkdirSync(join(home, "real"));
    symlinkSync(join(home, "real"), join(home, "via-link"));
    assert.equal(botsRoot({ HOME: home, PASEO_BOTS_ROOT: join(home, "via-link") }), realpathSync(join(home, "real")));
    assert.equal(layout({ HOME: home, DINOBOT_HOME: join(home, "dh") }).data.bots, join(home, "dh", "data", "bots"));
  });
});

describe("dinobot data migrate", () => {
  it("moves the bots, links ~/bots, rewrites the records, keeps Claude history; a second run changes nothing", () => {
    const { home, L, bots } = fakeHome();
    const to = join(L.root, "data", "bots");
    assert.equal(migrationStatus(L, { HOME: home }).action, "migrate");
    const r1 = migrate(L, { env: { HOME: home } });
    assert.equal(r1.ok, true);
    assert.ok(r1.changed.length > 5, r1.changed.join("\n"));
    assert.equal(lstatSync(bots).isSymbolicLink(), true);
    assert.equal(realpathSync(bots), realpathSync(to));
    assert.equal(readFileSync(join(bots, "luna", "notes.md"), "utf8"), "# luna\nremember the milk\n", "old path still works");
    assert.equal(JSON.parse(readFileSync(join(L.paseoHome, "agents", "proj", "luna.json"), "utf8")).cwd, join(to, "luna"));
    assert.equal(JSON.parse(readFileSync(join(L.paseoHome, "agents", "proj", "luna.json"), "utf8")).title, `${bots}x is not a path`, "not a whole path: untouched");
    assert.equal(JSON.parse(readFileSync(join(L.paseoHome, "agents", "proj", "room.json"), "utf8")).cwd, join(home, ".local", "state", "bot-rooms", "r"));
    assert.deepEqual(JSON.parse(readFileSync(join(L.paseoHome, "projects", "projects.json"), "utf8")), [{ root: join(to, "luna") }, { root: to }]);
    assert.match(readFileSync(L.envFile, "utf8"), new RegExp(`^PASEO_BOTS_ROOT=${to}$`, "m"));
    // Claude Code finds the same transcripts under the new folder's key.
    const projects = join(to, ".cc", "rex", "claude-config", "projects");
    assert.equal(readFileSync(join(projects, claudeKey(join(to, "rex")), "s1.jsonl"), "utf8"), `{"cwd":"${join(bots, "rex")}"}\n`);
    assert.equal(existsSync(join(projects, claudeKey(join(to, "rex", "research", "w1")), "s2.jsonl")), true);
    assert.equal(statMode(dirname(to)), "700", "data/ is owner-only");
    const after1 = snapshot(home);
    const r2 = migrate(L, { env: { HOME: home } });
    assert.deepEqual(r2.changed, []);
    assert.equal(r2.status, "nothing to migrate");
    assert.deepEqual(snapshot(home), after1, "second run: no change");
  });

  it("--undo restores the old layout exactly", () => {
    const { home, L } = fakeHome();
    const before = snapshot(home);
    migrate(L, { env: { HOME: home } });
    assert.notDeepEqual(snapshot(home), before);
    const u = undoMigration(L, { env: { HOME: home } });
    assert.equal(u.ok, true, u.status);
    assert.deepEqual(snapshot(home), before);
    // and again: migrate, undo, still the same
    migrate(L, { env: { HOME: home } });
    undoMigration(L, { env: { HOME: home } });
    assert.deepEqual(snapshot(home), before);
  });

  it("a run cut short after the move is finished by the next one", () => {
    const { home, L, bots } = fakeHome();
    const to = join(L.root, "data", "bots");
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    // the move happened, nothing else
    renameSync(bots, to);
    symlinkSync(to, bots);
    assert.equal(migrationStatus(L, { HOME: home }).action, "migrate");
    migrate(L, { env: { HOME: home } });
    assert.equal(JSON.parse(readFileSync(join(L.paseoHome, "agents", "proj", "pip.json"), "utf8")).cwd, join(to, "pip"));
    assert.equal(migrationStatus(L, { HOME: home }).action, "none");
  });

  it("leaves a PASEO_BOTS_ROOT of the user's own choosing alone; refuses when both folders exist", () => {
    const { home, L } = fakeHome();
    writeFileSync(L.envFile, `PASEO_BOTS_ROOT=${join(home, "elsewhere")}\n`);
    const r = migrate(L, { env: { HOME: home } });
    assert.deepEqual(r.changed, []);
    assert.match(r.status, /your own choice/);
    const b = fakeHome();
    mkdirSync(join(b.L.root, "data", "bots"), { recursive: true });
    const r2 = migrate(b.L, { env: { HOME: b.home } });
    assert.equal(r2.ok, false);
    assert.match(r2.status, /both/);
  });

  it("the command refuses while the daemon runs; --undo holds the old layout across daemon starts", () => {
    const { home, L, bots } = fakeHome();
    const lines = [];
    const print = (s) => lines.push(s);
    put(join(L.paseoHome, "paseo.pid"), JSON.stringify({ pid: process.pid }));
    assert.equal(dataCommand(L, { _: ["data", "migrate"] }, { env: { HOME: home }, print }).ok, false);
    assert.match(lines.join("\n"), /Stop it first/);
    rmSync(join(L.paseoHome, "paseo.pid"));
    assert.equal(dataCommand(L, { _: ["data", "migrate"] }, { env: { HOME: home }, print }).ok, true);
    assert.equal(lstatSync(bots).isSymbolicLink(), true);
    assert.equal(dataCommand(L, { _: ["data", "migrate"], undo: true }, { env: { HOME: home }, print }).ok, true);
    assert.equal(lstatSync(bots).isDirectory(), true);
    dataCommand(L, { _: ["data", "migrate"], "on-start": true }, { env: { HOME: home }, print });
    assert.equal(lstatSync(bots).isDirectory(), true, "held: the daemon start does not migrate again");
    dataCommand(L, { _: ["data", "migrate"] }, { env: { HOME: home }, print });
    assert.equal(lstatSync(bots).isSymbolicLink(), true);
    assert.equal(existsSync(join(L.root, "data-migrate.hold")), false);
  });

  it("a plain uninstall keeps data/ (the bots); --purge takes it and the ~/bots link", () => {
    const { home, L, bots } = fakeHome();
    migrate(L, { env: { HOME: home } });
    const L2 = layout({ HOME: home });
    const plain = uninstallTargets(L2, { env: { HOME: home } }).map((t) => t.path);
    assert.ok(!plain.some((p) => p === L2.root || p.startsWith(join(L2.root, "data"))), plain.join("\n"));
    assert.ok(plain.includes(L2.paseoHome));
    const purge = uninstallTargets(L2, { purge: true, env: { HOME: home } }).map((t) => t.path);
    assert.ok(purge.includes(L2.root) && purge.includes(bots), purge.join("\n"));
  });
});

describe("secrets/: the daemon's keys and tokens", () => {
  const withSecrets = () => {
    const h = fakeHome();
    for (const name of SECRET_FILES) put(join(h.L.paseoHome, name), `${name} content\n`);
    return h;
  };
  const secrets = (L) => join(L.root, "secrets");

  it("moves every secret file into secrets/ (0700, 0600), links the old paths, sets PASEO_SECRETS_DIR; a second run changes nothing", () => {
    const { home, L } = withSecrets();
    put(join(L.paseoHome, "push-tokens.json"), "push\n", 0o644); // a loose mode is tightened
    const idBefore = pairingIdentity({ paseoHome: L.paseoHome, envFile: L.envFile });
    const r = migrateSecrets(L);
    assert.equal(r.ok, true);
    assert.equal(statMode(secrets(L)), "700");
    for (const name of SECRET_FILES) {
      const target = join(secrets(L), name);
      assert.equal(lstatSync(target).isFile(), true, name);
      assert.equal(statMode(target), "600", name);
      assert.equal(readlinkSync(join(L.paseoHome, name)), join("..", "secrets", name), `${name}: old path is a symlink for one release`);
    }
    assert.equal(readFileSync(join(L.paseoHome, "daemon-keypair.json"), "utf8"), "daemon-keypair.json content\n", "readable through the old path");
    assert.match(readFileSync(L.envFile, "utf8"), new RegExp(`^PASEO_SECRETS_DIR=${secrets(L)}$`, "m"));
    assert.equal(statMode(L.envFile), "600");
    assert.deepEqual(pairingIdentity({ paseoHome: L.paseoHome, envFile: L.envFile }), idBefore, "pairing identity unchanged: the phone stays paired");
    assert.deepEqual(migrateSecrets(L).changed, []);
    onStart(L, { env: { HOME: home } }); // moves the bots too
    const after1 = snapshot(home);
    onStart(L, { env: { HOME: home } });
    assert.deepEqual(migrateSecrets(L).changed, []);
    assert.deepEqual(snapshot(home), after1, "second (and third) run: no change");
  });

  it("a plain file at an old path (an older daemon after a rollback) is newer: it replaces the moved copy and is linked again", () => {
    const { L } = withSecrets();
    migrateSecrets(L);
    const old = join(L.paseoHome, "session-tokens.json");
    rmSync(old); // what an atomic write by a daemon without secrets/ support does to the link
    put(old, "newer tokens\n");
    const r = migrateSecrets(L);
    assert.ok(r.changed.some((c) => c.includes("moved")), r.changed.join("\n"));
    assert.equal(readFileSync(join(secrets(L), "session-tokens.json"), "utf8"), "newer tokens\n");
    assert.equal(lstatSync(old).isSymbolicLink(), true);
  });

  it("data migrate --undo puts the secrets back byte for byte; data migrate moves them again", () => {
    const { home, L } = withSecrets();
    const before = snapshot(home);
    const print = () => {};
    assert.equal(dataCommand(L, { _: ["data", "migrate"] }, { env: { HOME: home }, print }).ok, true);
    assert.equal(lstatSync(join(L.paseoHome, "local-credential")).isSymbolicLink(), true);
    assert.equal(dataCommand(L, { _: ["data", "migrate"], undo: true }, { env: { HOME: home }, print }).ok, true);
    rmSync(join(L.root, "data-migrate.hold"));
    rmSync(secrets(L), { recursive: true });
    assert.deepEqual(snapshot(home), before);
    dataCommand(L, { _: ["data", "migrate"] }, { env: { HOME: home }, print });
    assert.equal(readFileSync(join(secrets(L), "local-credential"), "utf8"), "local-credential content\n");
  });

  it("undo keeps a plain file an older daemon wrote at the old path", () => {
    const { L } = withSecrets();
    migrateSecrets(L);
    const old = join(L.paseoHome, "pairing-ticket-key");
    rmSync(old);
    put(old, "newer key\n");
    undoSecrets(L);
    assert.equal(readFileSync(old, "utf8"), "newer key\n");
    assert.doesNotMatch(readFileSync(L.envFile, "utf8"), /PASEO_SECRETS_DIR/);
  });

  it("the resolver: secrets/ when the file is there, the old copy while it is not moved, symlinks followed without the variable", () => {
    const { L } = withSecrets();
    const dir = secrets(L);
    assert.equal(secretFile(L.paseoHome, "daemon-keypair.json", dir), join(L.paseoHome, "daemon-keypair.json"), "not moved yet");
    assert.equal(secretFile(L.paseoHome, "daemon-keypair.json"), join(L.paseoHome, "daemon-keypair.json"));
    migrateSecrets(L);
    assert.equal(secretFile(L.paseoHome, "daemon-keypair.json", dir), join(dir, "daemon-keypair.json"));
    assert.equal(secretFile(L.paseoHome, "daemon-keypair.json"), realpathSync(join(dir, "daemon-keypair.json")));
    rmSync(join(L.paseoHome, "daemon-keypair.json")); // next release: no link
    assert.equal(secretFile(L.paseoHome, "daemon-keypair.json", dir), join(dir, "daemon-keypair.json"));
  });

  it("an install with no daemon yet: nothing to move, nothing made", () => {
    const home = join(TMP, `e${++n}`);
    mkdirSync(home, { recursive: true });
    const L = layout({ HOME: home });
    assert.equal(migrateSecrets(L).status, "no secrets to move");
    assert.equal(existsSync(L.root), false);
  });
});

describe("housekeeping at daemon start", () => {
  it("rotates a big daemon.log, drops dated logs past 14 days, keeps newer ones", () => {
    const { L } = fakeHome();
    const now = Date.parse("2026-12-04T12:00:00Z");
    put(join(L.paseoHome, "daemon.log"), "x".repeat(11 * 1024 * 1024));
    put(join(L.paseoHome, "20261101-0201-01-daemon.log"), "old");
    put(join(L.paseoHome, "20261201-0201-01-daemon.log"), "new");
    utimesSync(join(L.paseoHome, "20261101-0201-01-daemon.log"), new Date(now - 30 * 86_400_000), new Date(now - 30 * 86_400_000));
    utimesSync(join(L.paseoHome, "20261201-0201-01-daemon.log"), new Date(now - 3 * 86_400_000), new Date(now - 3 * 86_400_000));
    const out = rotateLogs(L, { now });
    assert.equal(existsSync(join(L.paseoHome, "20261101-0201-01-daemon.log")), false);
    assert.equal(existsSync(join(L.paseoHome, "20261201-0201-01-daemon.log")), true);
    assert.equal(readFileSync(join(L.paseoHome, "daemon.log"), "utf8"), "");
    assert.ok(readdirSync(L.paseoHome).some((f) => /^daemon-20261204-1200\.log$/.test(f)), out.join("\n"));
  });

  /** Old (100 days) chat image original, full-size copy, thumbnail sidecar and upload, plus a fresh image. */
  const oldMedia = (L, now) => {
    const img = join(L.paseoHome, "chat-images", `${"a".repeat(64)}.png`);
    const full = join(L.paseoHome, "chat-images", "thumbs", `${"a".repeat(64)}-full.jpg`);
    const thumb = join(L.paseoHome, "chat-images", "thumbs", `${"a".repeat(64)}.json`);
    const fresh = join(L.paseoHome, "chat-images", `${"b".repeat(64)}.jpg`);
    const upload = join(L.paseoHome, "uploads", "upload_1");
    put(full);
    put(fresh);
    put(join(upload, "f.pdf"));
    const old = new Date(now - 100 * 86_400_000);
    for (const p of [img, full, thumb, upload]) utimesSync(p, old, old);
    return [img, full, thumb, fresh, upload];
  };

  it("media: kept forever by default (no config.json, empty retention, mediaDays 0), also through a daemon start", () => {
    const { home, L } = fakeHome();
    const now = Date.now();
    const files = oldMedia(L, now);
    rmSync(join(L.root, "config.json"), { force: true });
    assert.deepEqual(pruneMedia(L, { now }), []);
    for (const cfg of [{}, { retention: {} }, { retention: { logDays: 14 } }, { retention: { mediaDays: 0 } }, { retention: { mediaDays: -1 } }, { retention: { mediaDays: "90" } }]) {
      put(join(L.root, "config.json"), JSON.stringify(cfg));
      assert.deepEqual(pruneMedia(L, { now }), [], JSON.stringify(cfg));
    }
    rmSync(join(L.root, "config.json"), { force: true });
    const lines = onStart(L, { env: { HOME: home } });
    assert.ok(lines.some((l) => l.startsWith("moved")), lines.join("\n"));
    assert.ok(!lines.some((l) => l.includes("removed media")), lines.join("\n"));
    dataCommand(L, { _: ["data", "migrate"], "on-start": true }, { env: { HOME: home }, print: () => {} });
    assert.deepEqual(files.map(existsSync), [true, true, true, true, true]);
  });

  it("media: an explicit mediaDays 90 drops originals and uploads past 90 days, keeps thumbnails, sidecars and newer files", () => {
    const { L } = fakeHome();
    const now = Date.now();
    const files = oldMedia(L, now);
    put(join(L.root, "config.json"), JSON.stringify({ retention: { mediaDays: 90 } }));
    const out = pruneMedia(L, { now });
    assert.equal(out.length, 3, out.join("\n"));
    assert.deepEqual(files.map(existsSync), [false, false, true, true, false]);
  });

  it("onStart never throws and migrates", () => {
    const { home, L, bots } = fakeHome();
    const lines = onStart(L, { env: { HOME: home } });
    assert.ok(lines.some((l) => l.startsWith("moved")), lines.join("\n"));
    assert.equal(lstatSync(bots).isSymbolicLink(), true);
  });
});

function statMode(p) {
  return (lstatSync(p).mode & 0o777).toString(8);
}
