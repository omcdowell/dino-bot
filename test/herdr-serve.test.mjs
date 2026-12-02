// One owner for the workers' herdr server: node --test test/herdr-serve.test.mjs
// (dinobot-herdr.service crash loop, 23 Nov: 70,000+ "already running" restarts every 5 s.)
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { serveHerdr, sessionAnswers } from "../lib/herdr.mjs";
import { HERDR_MANAGED_ENV, launchdAgents, systemdUnits } from "../lib/service.mjs";
import { layout } from "../lib/util.mjs";

/** A scripted serveHerdr world: `answers` is a list of results returned in order (last repeats). */
function world({ answers, exits = [], stopAfterStarts = Infinity }) {
  const log = [];
  let a = 0;
  let starts = 0;
  let stop = false;
  return {
    log,
    deps: {
      session: "paseo-bots",
      watchMs: 1,
      answers: async () => {
        const r = answers[Math.min(a, answers.length - 1)];
        a++;
        log.push(`answers:${r ? "yes" : "no"}`);
        return r;
      },
      startServer: () => {
        const code = exits[starts] ?? 0;
        starts++;
        log.push("start");
        if (starts >= stopAfterStarts) stop = true;
        return { exited: Promise.resolve(code) };
      },
      sleep: async () => log.push("sleep"),
      log: () => {},
      stopping: () => stop,
    },
    starts: () => starts,
  };
}

const SOCK = { name: "paseo-bots", running: true, socket_path: "/h/.config/herdr/sessions/paseo-bots/herdr.sock" };

describe("herdr-serve: one owner, no restart loop", () => {
  it("nothing answers: starts `herdr server` once and returns its exit code (the service restarts on a crash)", async () => {
    const w = world({ answers: [null], exits: [3] });
    assert.equal(await serveHerdr(w.deps), 3);
    assert.deepEqual(w.log, ["answers:no", "start", "answers:no"]);
  });

  it("a healthy server already holds the socket: adopts it (no start, no exit 1), then takes over when it goes", async () => {
    // Answers 3 times (first check + 2 watch rounds), then is gone; ours then runs and exits cleanly.
    const w = world({ answers: [SOCK, SOCK, SOCK, null, null], exits: [0] });
    assert.equal(await serveHerdr(w.deps), 0);
    assert.deepEqual(w.log, ["answers:yes", "answers:yes", "sleep", "answers:yes", "sleep", "answers:no", "answers:no", "start"]);
    assert.equal(w.starts(), 1);
  });

  it("an adopted server that keeps answering is never replaced, however long it runs", async () => {
    const w = world({ answers: [SOCK] });
    let rounds = 0;
    const r = await serveHerdr({ ...w.deps, sleep: async () => void rounds++, stopping: () => rounds >= 500 });
    assert.equal(r, 0);
    assert.equal(rounds, 500);
    assert.equal(w.starts(), 0);
  });

  it("loses a start race (exit 1 'already running' while another answers): adopts the winner instead of exiting", async () => {
    const w = world({ answers: [null, SOCK, SOCK, null, null], exits: [1, 0] });
    assert.equal(await serveHerdr(w.deps), 0);
    assert.deepEqual(w.log, ["answers:no", "start", "answers:yes", "answers:yes", "answers:no", "answers:no", "start"]);
  });

  it("stopped by the service manager: exits 0 and starts nothing more", async () => {
    const w = world({ answers: [null], exits: [143], stopAfterStarts: 1 });
    assert.equal(await serveHerdr(w.deps), 0);
    assert.equal(w.starts(), 1);
  });
});

describe("sessionAnswers: running AND the API answers", () => {
  const list = (sessions) => ({ code: 0, stdout: JSON.stringify({ sessions }) });
  it("healthy: session listed running and `agent list` on its socket succeeds", async () => {
    const calls = [];
    const exec = async (_bin, args, { env }) => {
      calls.push(`${args.join(" ")} session=${env.HERDR_SESSION} sock=${env.HERDR_SOCKET_PATH ?? "-"}`);
      return args[0] === "session" ? list([{ name: "default", running: true, socket_path: "/u.sock" }, SOCK]) : { code: 0, stdout: "{}" };
    };
    // Pane vars from the caller's own herdr are dropped: they would point at another server.
    const info = await sessionAnswers("herdr", "paseo-bots", { exec, base: { HERDR_SOCKET_PATH: "/u.sock", HERDR_PANE_ID: "p1" } });
    assert.deepEqual(info, SOCK);
    assert.deepEqual(calls, ["session list --json session=paseo-bots sock=-", `agent list session=paseo-bots sock=${SOCK.socket_path}`]);
  });
  it("not listed, listed but not running, stale socket (API fails), or herdr missing: null", async () => {
    const cases = [
      async () => list([]),
      async () => list([{ ...SOCK, running: false }]),
      async (_b, args) => (args[0] === "session" ? list([SOCK]) : { code: 1, stdout: "" }),
      async () => ({ code: 127, stdout: "" }),
      async () => ({ code: 0, stdout: "not json" }),
    ];
    for (const exec of cases) assert.equal(await sessionAnswers("herdr", "paseo-bots", { exec, base: {} }), null);
  });
});

describe("services: the unit is the herdr server's one owner", () => {
  const L = layout({ HOME: "/tmp/x/h" });
  it("systemd: the herdr unit runs herdr-serve (not a bare `herdr server`), the daemon is told it is managed", () => {
    const u = systemdUnits(L);
    const herdr = u["dinobot-herdr.service"];
    assert.match(herdr, /^ExecStart=\S+\/dinobot herdr-serve --session paseo-bots$/m);
    assert.doesNotMatch(herdr, /^ExecStart=.*herdr server/m);
    assert.match(herdr, /^Restart=always$/m);
    assert.match(u["dinobot.service"], new RegExp(`^Environment=${HERDR_MANAGED_ENV}=1$`, "m"));
    // Setup without herdr: the plugin keeps its own on-demand start.
    assert.doesNotMatch(systemdUnits(L, { herdr: false })["dinobot.service"], new RegExp(HERDR_MANAGED_ENV));
  });
  it("launchd: the same command and flag", () => {
    const a = launchdAgents(L);
    assert.match(a["app.dinobot.herdr.plist"], /<string>herdr-serve<\/string>\s*<string>--session<\/string>\s*<string>paseo-bots<\/string>/);
    assert.match(a["app.dinobot.daemon.plist"], new RegExp(`<key>${HERDR_MANAGED_ENV}</key><string>1</string>`));
    assert.doesNotMatch(launchdAgents(L, { herdr: false })["app.dinobot.daemon.plist"], new RegExp(HERDR_MANAGED_ENV));
  });
});
