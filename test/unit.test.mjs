// Unit tests: node --test test/unit.test.mjs  (temp dirs under ./.test-tmp, never /tmp)
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { botIdFor, createStarterBot, starterAvatarJson, trashBot } from "../lib/bots.mjs";
import { readEnvFile, writeBotsSettings, writeDaemonConfig, writeDaemonEnv } from "../lib/config.mjs";
import { desktopAppHint, macDesktopAppVersion, plistShortVersion } from "../lib/desktop-app.mjs";
import { detectSignIns, isTailnetIp, lanIp, subscriptionFor } from "../lib/detect.mjs";
import { botsSettingsSession, herdrGc, launchIndex, mergePanes, normalizeSession, planGc, sessionEnv } from "../lib/herdr.mjs";
import { buildOffer, desktopPairLines, offerEndpoints, offerUrl } from "../lib/offer.mjs";
import { gcSessionFor, launchdAgents, startServices, systemdUnits, uninstallServices } from "../lib/service.mjs";
import { gcTimer } from "../lib/doctor.mjs";
import { defaultOption } from "../lib/signin.mjs";
import { layout, Prompter } from "../lib/util.mjs";

const TMP = join(import.meta.dirname, "..", ".test-tmp");
mkdirSync(TMP, { recursive: true });
const tmp = () => mkdtempSync(join(TMP, "t-"));
after(() => rmSync(TMP, { recursive: true, force: true }));

function fakeLayout() {
  const home = tmp();
  return layout({ HOME: home });
}

describe("offer", () => {
  it("tells desktop users the full pair --link command (with ~, ~/.dinobot/bin is not on PATH)", () => {
    const lines = desktopPairLines({ bin: "/home/sam/.dinobot/bin", home: "/home/sam" }, { product: "DinoBot", productId: "dinobot" });
    assert.match(lines[0], /DinoBot desktop app.*Paste pairing link/);
    assert.equal(lines[1], "  ~/.dinobot/bin/dinobot pair --link");
    const custom = desktopPairLines({ bin: "/opt/db/bin", home: "/home/sam" }, { product: "DinoBot", productId: "dinobot" });
    assert.equal(custom[1], "  /opt/db/bin/dinobot pair --link");
  });
  it("offers one address: the tailnet IP (no MagicDNS name, .local, LAN or localhost)", () => {
    const eps = offerEndpoints({ port: 6767, tailscale: { running: true, dnsName: "box.tail1.ts.net", ip: "100.64.0.7" }, hostname: "box", lanIp: "192.168.1.20" });
    assert.deepEqual(eps, ["100.64.0.7:6767"]);
    assert.deepEqual(offerEndpoints({ port: 6767, tailscale: { running: true, dnsName: "box.tail1.ts.net", ip: null } }), []);
  });
  it("offers nothing when Tailscale is not running", () => {
    assert.deepEqual(offerEndpoints({ port: 1, tailscale: { running: false, dnsName: "x", ip: "100.64.0.1" } }), []);
  });
  it("encodes a v3 offer the app parses (dinobot:// link, base64url JSON fragment)", () => {
    const offer = buildOffer({ serverId: "srv", daemonPublicKeyB64: "key", endpoints: ["h:1"], password: "pw" });
    const url = offerUrl(offer);
    assert.ok(url.startsWith("dinobot://pair/#offer="));
    const back = JSON.parse(Buffer.from(url.split("#offer=")[1], "base64url").toString("utf8"));
    assert.deepEqual(back, { v: 3, serverId: "srv", daemonPublicKeyB64: "key", endpoints: ["h:1"], password: "pw" });
  });
});

describe("detect", () => {
  it("maps sign-ins to rel-import subscriptions", () => {
    assert.equal(subscriptionFor("anthropic", "oauth", {}), "claude-pro");
    assert.equal(subscriptionFor("anthropic", "oauth", { DINOBOT_CLAUDE_PLAN: "max" }), "claude-max");
    assert.equal(subscriptionFor("anthropic", "api_key", {}), "anthropic-api");
    assert.equal(subscriptionFor("openai-codex", "oauth", {}), "chatgpt");
    assert.equal(subscriptionFor("github-copilot", "oauth", {}), "copilot");
    assert.equal(subscriptionFor("cursor", "api_key", {}), null);
  });
  it("finds pi logins and env keys, and never copies a Codex CLI login", () => {
    const L = fakeLayout();
    mkdirSync(L.piAgentDir, { recursive: true });
    writeFileSync(join(L.piAgentDir, "auth.json"), JSON.stringify({ "github-copilot": { type: "oauth", access: "a" }, cursor: { type: "api_key", key: "k" } }));
    mkdirSync(join(L.home, ".codex"));
    writeFileSync(join(L.home, ".codex", "auth.json"), JSON.stringify({ tokens: { refresh_token: "r" } }));
    const r = detectSignIns({ piAgentDir: L.piAgentDir, home: L.home, env: { OPENROUTER_API_KEY: "or-key" } });
    assert.deepEqual(r.found.map((f) => [f.subscription, f.source]), [["copilot", "pi"], ["openrouter", "env OPENROUTER_API_KEY"]]);
    assert.equal(r.codexCli, true);
    assert.equal(defaultOption([{ provider: "github-copilot" }, { provider: "openai-codex" }], r).provider, "openai-codex");
  });
  it("tells tailnet addresses apart and skips them as LAN", () => {
    assert.ok(isTailnetIp("100.127.255.1"));
    assert.ok(!isTailnetIp("100.20.1.1"));
    const iface = (address) => [{ address, family: "IPv4", internal: false }];
    assert.equal(lanIp({ tailscale0: iface("100.64.0.2"), docker0: iface("172.17.0.1"), wlan0: iface("192.168.0.9") }), "192.168.0.9");
  });
});

describe("config", () => {
  it("writes a private env file with a password it keeps on re-run", () => {
    const L = fakeLayout();
    const a = writeDaemonEnv(L, { port: 6768, listen: "100.64.0.7:6768", directEndpoints: ["box.ts.net:6768"] });
    assert.equal(statSync(L.envFile).mode & 0o777, 0o600);
    assert.equal(a.PASEO_LISTEN, "100.64.0.7:6768");
    assert.equal(a.PASEO_PAIR_LINK_SCHEME, "dinobot");
    assert.equal(a.PASEO_RELAY_ENABLED, "false");
    assert.equal(a.PASEO_DIRECT_E2EE, "required");
    assert.ok(a.PATH.startsWith(L.bin));
    const b = writeDaemonEnv(L, { port: 6768, listen: "100.64.0.7:6768", directEndpoints: [] });
    assert.equal(b.PASEO_PASSWORD, a.PASEO_PASSWORD);
    assert.equal(readEnvFile(L.envFile).PASEO_BOTS_ROOT, L.botsRoot);
  });
  it("daemon config: own PASEO_HOME, relay off, bots plugin and OptChat from ~/.dinobot only", () => {
    const L = fakeLayout();
    mkdirSync(L.paseoHome, { recursive: true });
    writeFileSync(join(L.paseoHome, "config.json"), JSON.stringify({ daemon: { terminalProfiles: [1] }, plugins: { other: { source: "npm" } } }));
    writeDaemonConfig(L, { mainModel: "openai-codex/gpt-6-sol" });
    const cfg = JSON.parse(readFileSync(join(L.paseoHome, "config.json"), "utf8"));
    assert.deepEqual(cfg.daemon.terminalProfiles, [1]);
    assert.equal(cfg.daemon.relay.enabled, false);
    assert.equal(cfg.daemon.agentProfiles[0].model, "openai-codex/gpt-6-sol");
    assert.equal(cfg.plugins.bots.path, join(L.app, "bots"));
    assert.ok(cfg.plugins.other);
    assert.ok(cfg.agents.providers.optchat.command.filter((p) => p.startsWith("/")).every((p) => p.startsWith(L.root)));
    assert.ok(!JSON.stringify(cfg).includes("/code/"));
  });
  it("bots settings carry both branch formats and keep the user's other keys", () => {
    const L = fakeLayout();
    mkdirSync(L.botsRoot, { recursive: true });
    writeFileSync(join(L.botsRoot, ".settings.json"), JSON.stringify({ extensions: ["/x.ts"], user: { aliases: ["sam"] } }));
    writeBotsSettings(L, { userName: "Sam", escalation: "juniper", defaultModel: "anthropic/claude-sonnet-5-5" });
    const s = JSON.parse(readFileSync(join(L.botsRoot, ".settings.json"), "utf8"));
    assert.deepEqual(s.user, { name: "Sam", aliases: ["sam"] });
    assert.equal(s.ownerName, "Sam");
    assert.equal(s.escalation, "juniper");
    assert.equal(s.escalationBot, "juniper");
    assert.deepEqual(s.herdr, { session: "paseo-bots" });
    assert.deepEqual(s.extensions, ["/x.ts"]);
  });
});

describe("services", () => {
  it("systemd units: daemon from the env file, a separate herdr session and a templated GC", () => {
    const L = fakeLayout();
    const u = systemdUnits(L);
    assert.match(u["dinobot.service"], new RegExp(`EnvironmentFile=${L.envFile}`));
    assert.match(u["dinobot-herdr.service"], /Environment=HERDR_SESSION=paseo-bots/);
    assert.match(u["dinobot-herdr-gc@.service"], /HERDR_SESSION=%i/);
    assert.match(u["dinobot-herdr-gc@.service"], /herdr-gc --session %i --apply/);
    // No unit runs sudo. The units embed the temp HOME, whose path is the checkout's (any name), so
    // drop it before looking for a sudo command word.
    const text = Object.values(u).join("\n").replaceAll(L.home, "<home>");
    assert.doesNotMatch(text, /(^|[\s=;&|"'/])sudo(\s|$)/m);
  });
  it("launchd agents are valid-looking plists with RunAtLoad", () => {
    const L = fakeLayout();
    const a = launchdAgents(L);
    assert.equal(Object.keys(a).length, 3);
    assert.match(a["app.dinobot.daemon.plist"], /<key>RunAtLoad<\/key><true\/>/);
    assert.match(a["app.dinobot.herdr.plist"], /<string>paseo-bots<\/string>/);
  });
});

describe("herdr GC timer follows the bots settings' herdr.session", () => {
  // Each case: what .settings.json says -> the GC timer instance (%i) start, uninstall and doctor use.
  const cases = [
    ["herdr.session: null", { herdr: { session: null } }, "default"],
    ["herdr.session: a name", { herdr: { session: "custom-session" } }, "custom-session"],
    ["no herdr.session", { user: { name: "bot-owner" } }, "paseo-bots"],
    ["no .settings.json", undefined, "paseo-bots"],
  ];
  const withSettings = (settings) => {
    const L = fakeLayout();
    mkdirSync(L.botsRoot, { recursive: true });
    if (settings) writeFileSync(join(L.botsRoot, ".settings.json"), JSON.stringify(settings));
    return L;
  };
  const recorder = (out = () => "") => {
    const calls = [];
    const exec = async (cmd, args) => (calls.push([cmd, ...args].join(" ")), { code: 0, stdout: out(cmd, args), stderr: "" });
    return { calls, exec };
  };

  for (const [name, settings, want] of cases) {
    it(`${name} -> dinobot-herdr-gc@${want}`, async () => {
      const L = withSettings(settings);
      assert.equal(gcSessionFor(L), want);

      const start = recorder((cmd) => (cmd === "loginctl" ? "Linger=yes\n" : ""));
      await startServices(L, "systemd", { exec: start.exec });
      const gcStarts = start.calls.filter((c) => c.includes("herdr-gc@") && !c.includes(" list-units "));
      assert.deepEqual(gcStarts, [`systemctl --user enable --now dinobot-herdr-gc@${want}.timer`]);
      assert.ok(start.calls.includes("systemctl --user enable --now dinobot-herdr.service"), "herdr service unchanged");

      const doc = recorder((_c, args) => (args[1] === "is-enabled" ? "enabled\n" : "active\n"));
      const check = await gcTimer(L, "systemd", "paseo-bots", { exec: doc.exec });
      assert.equal(check.status, "ok");
      assert.equal(check.detail, `dinobot-herdr-gc@${want}.timer enabled`);
      assert.ok(doc.calls.every((c) => c.endsWith(`dinobot-herdr-gc@${want}.timer`)), doc.calls.join(" | "));

      const un = recorder();
      await uninstallServices(L, "systemd", { session: "paseo-bots", exec: un.exec });
      const disable = un.calls.find((c) => c.startsWith("systemctl --user disable --now"));
      const reset = un.calls.find((c) => c.startsWith("systemctl --user reset-failed"));
      const sessions = [...new Set(["paseo-bots", want])];
      for (const s of sessions) {
        assert.ok(disable.includes(`dinobot-herdr-gc@${s}.timer`), `disable ${s}`);
        assert.ok(reset.includes(`dinobot-herdr-gc@${s}.timer`) && reset.includes(`dinobot-herdr-gc@${s}.service`), `reset-failed ${s}`);
      }
      assert.equal(disable.match(/herdr-gc@/g).length, sessions.length, "no duplicate GC unit");
    });
  }

  describe("start disables GC instances for any other session", () => {
    const listed = (...units) => (cmd, args) =>
      cmd === "loginctl" ? "Linger=yes\n" : args[1] === "list-units" ? units.map((u) => `${u} loaded active waiting GC\n`).join("") : "";
    const gcCalls = (calls) => calls.filter((c) => /herdr-gc@/.test(c) && !c.includes(" list-units "));
    const wants = (L, ...names) => {
      const dir = join(L.home, ".config", "systemd", "user", "timers.target.wants");
      mkdirSync(dir, { recursive: true });
      for (const n of names) writeFileSync(join(dir, n), "");
    };

    it("herdr.session: null with a loaded and enabled @paseo-bots -> disable + reset-failed it, enable @default", async () => {
      const L = withSettings({ herdr: { session: null } });
      wants(L, "dinobot-herdr-gc@paseo-bots.timer", "other.timer");
      const start = recorder(listed("dinobot-herdr-gc@paseo-bots.service", "dinobot-herdr-gc@paseo-bots.timer"));
      await startServices(L, "systemd", { exec: start.exec });
      assert.deepEqual(gcCalls(start.calls), [
        "systemctl --user disable --now dinobot-herdr-gc@paseo-bots.timer",
        "systemctl --user reset-failed dinobot-herdr-gc@paseo-bots.timer dinobot-herdr-gc@paseo-bots.service",
        "systemctl --user enable --now dinobot-herdr-gc@default.timer",
      ]);
    });

    it("only the current instance exists -> no disable or reset-failed", async () => {
      const L = withSettings({ herdr: { session: "custom-session" } });
      wants(L, "dinobot-herdr-gc@custom-session.timer");
      const start = recorder(listed("dinobot-herdr-gc@custom-session.timer", "dinobot-herdr-gc@custom-session.service"));
      await startServices(L, "systemd", { exec: start.exec });
      assert.deepEqual(gcCalls(start.calls), ["systemctl --user enable --now dinobot-herdr-gc@custom-session.timer"]);
    });

    it("an enabled-but-unloaded wants link is caught when list-units is empty or fails", async () => {
      for (const code of [0, 1]) {
        const L = withSettings({ herdr: { session: null } });
        wants(L, "dinobot-herdr-gc@paseo-bots.timer", "dinobot-herdr-gc@custom-session.timer");
        const calls = [];
        const exec = async (cmd, args) => (
          calls.push([cmd, ...args].join(" ")),
          { code: args[1] === "list-units" ? code : 0, stdout: cmd === "loginctl" ? "Linger=yes\n" : "", stderr: "" }
        );
        await startServices(L, "systemd", { exec });
        assert.deepEqual(gcCalls(calls), [
          "systemctl --user disable --now dinobot-herdr-gc@custom-session.timer dinobot-herdr-gc@paseo-bots.timer",
          "systemctl --user reset-failed dinobot-herdr-gc@custom-session.timer dinobot-herdr-gc@custom-session.service dinobot-herdr-gc@paseo-bots.timer dinobot-herdr-gc@paseo-bots.service",
          "systemctl --user enable --now dinobot-herdr-gc@default.timer",
        ]);
      }
    });
  });

  it("an explicit session is only the fallback; a partial layout falls back too", () => {
    assert.equal(gcSessionFor(withSettings(undefined), "bot-session"), "bot-session");
    assert.equal(gcSessionFor(withSettings({ herdr: { session: null } }), "bot-session"), "default");
    assert.equal(gcSessionFor({}, "bot-session"), "bot-session");
    assert.equal(gcSessionFor(undefined), "paseo-bots");
  });

  it("launchd: the GC agent passes no --session (herdr-gc reads the settings at each run)", () => {
    const a = launchdAgents(withSettings({ herdr: { session: "custom-session" } }));
    const gc = a["app.dinobot.herdr-gc.plist"];
    assert.match(gc, /<string>herdr-gc<\/string>\s*<string>--apply<\/string>/);
    assert.doesNotMatch(gc, /--session|HERDR_SESSION|custom-session|paseo-bots/);
  });
});

describe("herdr gc plan", () => {
  const now = 2_000_000_000;
  const ttlSec = 48 * 3600;
  const iso = (sec) => new Date(sec * 1000).toISOString();
  const launch = (worker, pane, sec, extra = {}) => JSON.stringify({ v: 1, type: "launch", ts: iso(sec + 5), since: iso(sec), worker, pane, ...extra });
  const done = (worker, sec) => JSON.stringify({ v: 1, type: "done", ts: iso(sec), worker });
  const plan = (panes, lines = []) => planGc(panes, { nowSec: now, ttlSec, launches: launchIndex(lines) });
  const actions = (p) => Object.fromEntries([...p.close, ...p.keep].map((r) => [r.pane_id, r.action]));

  it("legacy: closes only old, unfocused pi workers named -<epoch>", () => {
    const p = plan([
      { name: `w-old-${now - 50 * 3600}`, pane_id: "p1" },
      { name: `w-new-${now - 3600}`, pane_id: "p2" },
      { name: `w-focus-${now - 99 * 3600}`, pane_id: "p3", focused: true },
      { name: "no-age", pane_id: "p4" },
    ]);
    assert.deepEqual(p.close.map((r) => r.pane_id), ["p1"]);
    assert.deepEqual(p.keep.map((r) => r.action), ["keep_young", "skip_focused", "skip_no_age"]);
  });

  it("legacy: ages a pi worker by its session file's mtime", () => {
    const dir = tmp();
    const sess = join(dir, "s.jsonl");
    writeFileSync(sess, "{}\n");
    const p = planGc([{ name: "pi-w", pane_id: "p1", agent_session: { kind: "path", value: sess } }], { nowSec: Math.floor(Date.now() / 1000) + 50 * 3600, ttlSec });
    assert.equal(p.close[0]?.age_source, "session_mtime");
    const young = planGc([{ name: "pi-w", pane_id: "p1", agent_session: { kind: "path", value: sess } }], { nowSec: Math.floor(Date.now() / 1000), ttlSec });
    assert.equal(young.keep[0].action, "keep_young");
  });

  it("ages Claude Code / agy / codex workers from the launch registry (since), closing old ones", () => {
    const lines = [
      launch("bot-cc-old", "w1:p1", now - 50 * 3600, { engine: "cc" }),
      launch("bot-agy-old", "w1:p2", now - 72 * 3600, { engine: "agy" }),
      launch("bot-codex-new", "w2:p1", now - 2 * 3600, { engine: "codex" }),
    ];
    const p = plan(
      [
        { name: "bot-cc-old", agent: "claude", agent_status: "idle", pane_id: "w1:p1", workspace_id: "w1" },
        { name: null, agent: "agy", agent_status: "idle", tab_label: "bot-agy-old", pane_id: "w1:p2", workspace_id: "w1" },
        { name: "bot-codex-new", agent: "codex", agent_status: "idle", pane_id: "w2:p1", workspace_id: "w2" },
      ],
      lines,
    );
    assert.deepEqual(actions(p), { "w1:p1": "close", "w1:p2": "close", "w2:p1": "keep_young" });
    assert.equal(p.close[0].age_source, "registry_launch");
    assert.equal(p.close[0].age_hours, 50);
  });

  it("uses the done record (or doneAt/endedAt) over since, and the latest launch per pane", () => {
    const lines = [
      launch("bot-a", "w1:p1", now - 100 * 3600),
      done("bot-a", now - 10 * 3600), // finished recently: young
      launch("bot-b", "w1:p2", now - 100 * 3600, { doneAt: iso(now - 60 * 3600) }),
      launch("bot-old", "w1:p3", now - 100 * 3600),
      launch("bot-new", "w1:p3", now - 3600), // pane id reused by a newer launch
      done("bot-a", now - 200 * 3600), // done before the launch: ignored
    ];
    const p = plan(
      [
        { name: "bot-a", agent_status: "idle", pane_id: "w1:p1" },
        { name: "bot-b", agent_status: "idle", pane_id: "w1:p2" },
        { name: "bot-new", agent_status: "idle", pane_id: "w1:p3" },
      ],
      lines,
    );
    assert.deepEqual(actions(p), { "w1:p1": "keep_young", "w1:p2": "close", "w1:p3": "keep_young" });
    assert.equal(p.close[0].age_source, "registry_done");
  });

  it("never closes a working pane or a focused pane, however old", () => {
    const lines = [launch("bot-busy", "w1:p1", now - 500 * 3600), launch("bot-seen", "w1:p2", now - 500 * 3600)];
    const p = plan(
      [
        { name: "bot-busy", agent_status: "working", pane_id: "w1:p1" },
        { name: "bot-seen", agent_status: "idle", focused: true, pane_id: "w1:p2" },
        { name: `pi-w-${now - 99 * 3600}`, agent_status: "working", pane_id: "w1:p3" },
      ],
      lines,
    );
    assert.equal(p.close.length, 0);
    assert.deepEqual(actions(p), { "w1:p1": "skip_working", "w1:p2": "skip_focused", "w1:p3": "skip_working" });
  });

  it("keeps manual panes: no registry entry, or a reused pane id under another name", () => {
    const lines = [launch("bot-app-group", "w8:p1", now - 900 * 3600)];
    const p = plan(
      [
        { agent: "claude", agent_status: "idle", tab_label: "1", pane_id: "w8:p1" }, // registry pane id, not the worker's name
        { agent_status: "unknown", label: "SIGN-IN", tab_label: "SIGN-IN", pane_id: "w8:p2" },
        { agent: "codex", agent_status: "idle", agent_session: { kind: "id", value: "0193-uuid" }, pane_id: "w9:p2" },
      ],
      lines,
    );
    assert.equal(p.close.length, 0);
    assert.deepEqual(actions(p), { "w8:p1": "skip_no_age", "w8:p2": "skip_no_age", "w9:p2": "skip_no_age" });
  });

  it("closes an exited worker's shell pane (pane list only, status unknown) past the TTL", () => {
    const rows = mergePanes(
      [{ name: "bot-live", agent_status: "idle", pane_id: "w1:p1", tab_id: "w1:t1", workspace_id: "w1" }],
      [
        { agent_status: "idle", pane_id: "w1:p1", tab_id: "w1:t1", workspace_id: "w1", focused: false },
        { agent_status: "unknown", pane_id: "w1:p2", tab_id: "w1:t2", workspace_id: "w1", focused: false },
      ],
      [
        { tab_id: "w1:t1", label: "bot-live" },
        { tab_id: "w1:t2", label: "bot-code-map" },
      ],
    );
    const p = plan(rows, [launch("bot-live", "w1:p1", now - 3600), launch("bot-code-map", "w1:p2", now - 60 * 3600)]);
    assert.deepEqual(actions(p), { "w1:p1": "keep_young", "w1:p2": "close" });
    assert.equal(p.close[0].name, "bot-code-map");
  });
});

describe("herdr gc run", () => {
  const now = 2_000_000_000;
  const iso = (sec) => new Date(sec * 1000).toISOString();
  // A fake herdr: one shared workspace w1 with a stale worker tab and a kept manual tab.
  function fakeHerdr({ sessions }) {
    const calls = [];
    const exec = async (_bin, args, opts) => {
      calls.push({ args, env: opts.env });
      const ok = (result) => ({ code: 0, stdout: JSON.stringify({ result }), stderr: "" });
      const key = args.slice(0, 2).join(" ");
      if (key === "session list") return { code: 0, stdout: JSON.stringify({ sessions }), stderr: "" };
      if (key === "agent list") return ok({ agents: [{ name: "bot-stale", agent: "claude", agent_status: "idle", pane_id: "w1:p1", tab_id: "w1:t1", workspace_id: "w1", focused: false }] });
      if (key === "pane list")
        return ok({
          panes: [
            { agent: "claude", agent_status: "idle", pane_id: "w1:p1", tab_id: "w1:t1", workspace_id: "w1", focused: false },
            { agent_status: "unknown", pane_id: "w1:p2", tab_id: "w1:t2", workspace_id: "w1", focused: false, label: "notes" },
          ],
        });
      if (key === "tab list") return ok({ tabs: [{ tab_id: "w1:t1", label: "bot-stale" }, { tab_id: "w1:t2", label: "notes" }] });
      if (key === "pane close") return ok({ type: "ok" });
      return { code: 1, stdout: "", stderr: `unexpected ${args.join(" ")}` };
    };
    return { calls, exec };
  }

  it("in a shared workspace closes only the stale pane, never the workspace", async () => {
    const dir = tmp();
    const registryPath = join(dir, "launches.jsonl");
    writeFileSync(registryPath, JSON.stringify({ v: 1, type: "launch", ts: iso(now - 50 * 3600), worker: "bot-stale", pane: "w1:p1" }) + "\n");
    const { calls, exec } = fakeHerdr({ sessions: [{ name: "paseo-bots", running: true, socket_path: "/s/paseo.sock" }] });
    const r = await herdrGc({ herdrBin: "herdr", session: "paseo-bots", apply: true, registryPath, exec, base: {}, nowSec: now, logDir: join(dir, "logs") });
    assert.equal(r.ok, true);
    assert.deepEqual(r.report.close.map((x) => [x.pane_id, x.result]), [["w1:p1", "closed"]]);
    assert.deepEqual(r.report.keep.map((x) => [x.pane_id, x.action]), [["w1:p2", "skip_no_age"]]);
    const mutations = calls.filter((c) => /close/.test(c.args[1]) || c.args[0] === "workspace" || c.args[0] === "tab").map((c) => c.args.join(" "));
    assert.deepEqual(mutations, ["tab list", "pane close w1:p1"]);
    assert.ok(existsSync(join(dir, "logs", "herdr-gc-paseo-bots.json")));
  });

  it("dry run closes nothing", async () => {
    const dir = tmp();
    const registryPath = join(dir, "launches.jsonl");
    writeFileSync(registryPath, JSON.stringify({ v: 1, type: "launch", ts: iso(now - 50 * 3600), worker: "bot-stale", pane: "w1:p1" }) + "\n");
    const { calls, exec } = fakeHerdr({ sessions: [] });
    const r = await herdrGc({ herdrBin: "herdr", session: "x", registryPath, exec, base: {}, nowSec: now });
    assert.equal(r.report.close.length, 1);
    assert.equal(calls.filter((c) => c.args.includes("close")).length, 0);
  });

  it("targets herdr's default session: HERDR_SESSION=default, its socket, inherited pane vars dropped", async () => {
    const sessions = [
      { default: true, name: "default", running: true, socket_path: "/cfg/herdr/herdr.sock" },
      { default: false, name: "paseo-bots", running: true, socket_path: "/cfg/herdr/sessions/paseo-bots/herdr.sock" },
    ];
    const { exec } = fakeHerdr({ sessions });
    const base = { PATH: "/bin", HERDR_SESSION: "paseo-bots", HERDR_SOCKET_PATH: "/other.sock", HERDR_PANE_ID: "w9:p9" };
    for (const s of [null, undefined, "", "default"]) {
      const env = await sessionEnv("herdr", s, { exec, base });
      assert.equal(env.HERDR_SESSION, "default");
      assert.equal(env.HERDR_SOCKET_PATH, "/cfg/herdr/herdr.sock");
      assert.equal(env.HERDR_PANE_ID, undefined);
      assert.equal(env.PATH, "/bin");
    }
    const named = await sessionEnv("herdr", "paseo-bots", { exec, base });
    assert.equal(named.HERDR_SOCKET_PATH, "/cfg/herdr/sessions/paseo-bots/herdr.sock");
    // An unknown session never keeps an inherited socket (which would aim at another session).
    const unknown = await sessionEnv("herdr", "nope", { exec, base });
    assert.equal(unknown.HERDR_SOCKET_PATH, undefined);
    const r = await herdrGc({ herdrBin: "herdr", session: null, registryPath: join(tmp(), "none.jsonl"), exec, base, nowSec: now });
    assert.equal(r.report.session, "default");
    assert.equal(normalizeSession("  "), "default");
  });

  it("reads the workers' session from the bots settings (null = default)", () => {
    const dir = tmp();
    const f = join(dir, ".settings.json");
    writeFileSync(f, JSON.stringify({ herdr: { session: null } }));
    assert.equal(botsSettingsSession(f), "default");
    writeFileSync(f, JSON.stringify({ herdr: { session: "paseo-bots" } }));
    assert.equal(botsSettingsSession(f), "paseo-bots");
    writeFileSync(f, JSON.stringify({ user: {} }));
    assert.equal(botsSettingsSession(f), null);
    assert.equal(botsSettingsSession(join(dir, "missing.json")), null);
  });
});

describe("prompts", () => {
  it("counts only questions actually asked; presets and --yes ask nothing", () => {
    const p = new Prompter({ answers: { name: "Sam" }, input: ["", "2"] });
    assert.equal(p.ask("name", "Name?", "X"), "Sam");
    assert.deepEqual(p.checklist("extras", "Extras", [{ id: "coordinator", on: true, label: "c" }, { id: "import", on: false, label: "i" }]), { coordinator: true, import: false });
    assert.deepEqual(p.checklist("extras2", "Extras", [{ id: "coordinator", on: true, label: "c" }, { id: "import", on: false, label: "i" }]), { coordinator: true, import: true });
    assert.deepEqual(p.asked, ["extras", "extras2"]);
    const y = new Prompter({ assumeYes: true });
    assert.equal(y.choose("signin", "?", [{ id: "a" }, { id: "b" }], "b"), "b");
    assert.deepEqual(y.asked, []);
  });
});

describe("starter bot", () => {
  it("creates the plugin's bot layout, reuses it on re-run, and trashes instead of deleting", async () => {
    const L = fakeLayout();
    const models = {
      main: { provider: "openai-codex", model: "gpt-6-sol", thinking: "medium" },
      worker: { provider: "openai-codex", model: "gpt-6-sol", thinking: "medium" },
      compaction: { provider: "openai-codex", model: "gpt-5.6-terra", thinking: "low" },
    };
    const r = await createStarterBot(L, { models, subscription: "chatgpt" });
    assert.deepEqual(r, { botId: "juniper", created: true });
    const agents = readFileSync(join(L.optchatHome, "profiles", "juniper", "AGENTS.md"), "utf8");
    assert.match(agents, /^# Juniper/);
    assert.match(agents, /coordinator/);
    assert.doesNotMatch(agents, /bot-dm:begin|Bot-to-bot/, "AGENTS.md is the role only; the rules are the plugin's prompt section");
    const meta = JSON.parse(readFileSync(join(L.botsRoot, "juniper", ".bot.json"), "utf8"));
    assert.equal(meta.chat.provider, "optchat/openai-codex/gpt-6-sol");
    // The installer's pick is the host default, not the user's: the phone's "Choose models" must move it (paseo-bots onboarding.applyToBots).
    assert.equal(meta.chat.setup, true);
    assert.ok(!existsSync(join(L.botsRoot, "juniper", "avatar.json")), "no plugin in this fake app: no avatar.json");
    const cfg = JSON.parse(readFileSync(join(L.optchatHome, "profiles", "juniper", "config.json"), "utf8"));
    assert.equal(cfg.subscription, "chatgpt");
    assert.equal(cfg.setup, true);
    assert.equal(cfg.compactor.model, "gpt-5.6-terra");
    assert.deepEqual(await createStarterBot(L, { models }), { botId: "juniper", created: false });
    const trash = trashBot(L, "juniper");
    assert.ok(existsSync(join(trash, "bot", ".bot.json")));
    assert.ok(existsSync(join(trash, "profile", "AGENTS.md")));
    assert.ok(!existsSync(join(L.botsRoot, "juniper")));
    assert.equal(botIdFor("Tweety Bird"), "tweety-bird");
  });

  it("DA1: the starter bot gets a random default avatar.json (character in its default look), none without the plugin", async () => {
    const plugins = join(import.meta.dirname, "..", "plugins"); // <app>/bots = plugins/bots
    const first = await starterAvatarJson(plugins, () => 0);
    const last = await starterAvatarJson(plugins, () => 0.9999);
    assert.equal(first.character, "fc-jellyfish");
    assert.equal(last.character, "shrimp");
    for (const a of [first, last]) {
      assert.equal(a.v, 1);
      assert.equal(a.revision, 0, "any phone save replaces it");
      assert.equal(a.eyes, "original");
      assert.equal("colour" in a, false, "own colours");
      assert.equal(a.accessories.length, 1);
    }
    assert.equal(first.accessories[0].id, "top-hat");
    assert.equal(await starterAvatarJson(join(TMP, "no-such-app")), null);
    const L = { ...fakeLayout(), app: plugins };
    await createStarterBot(L, {});
    const saved = JSON.parse(readFileSync(join(L.botsRoot, "juniper", "avatar.json"), "utf8"));
    assert.equal(saved.revision, 0);
    assert.equal(typeof saved.character, "string");
  });

  it("a sign-in with no default compactor (model-defaults.ts) gets no config.json: the user picks in Choose models", async () => {
    const L = fakeLayout();
    const models = { main: { provider: "google", model: "gemini-3.1-pro-preview", thinking: "medium" }, worker: { provider: "google", model: "gemini-3.8-flash", thinking: "medium" } };
    assert.deepEqual(await createStarterBot(L, { models, subscription: "google" }), { botId: "juniper", created: true });
    assert.ok(existsSync(join(L.optchatHome, "profiles", "juniper", "AGENTS.md")));
    assert.ok(!existsSync(join(L.optchatHome, "profiles", "juniper", "config.json")));
  });
});

describe("cli output into a closed pipe", () => {
  it("`dinobot status | head` style: a reader that went away is not a crash (no EPIPE stack, exit 0)", async () => {
    const { spawn } = await import("node:child_process");
    const home = tmp();
    const child = spawn(process.execPath, [join(import.meta.dirname, "..", "lib", "cli.mjs"), "status"], {
      env: { PATH: process.env.PATH, HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.destroy(); // the reader is gone before the first line is written
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    const code = await new Promise((resolve) => child.on("close", (c) => resolve(c)));
    assert.doesNotMatch(stderr, /EPIPE|Unhandled 'error' event/);
    assert.equal(code, 0);
  });
});

describe("desktop app hint after `update`", () => {
  const plist = (v) => `<?xml version="1.0"?><plist><dict><key>CFBundleName</key><string>DinoBot</string><key>CFBundleShortVersionString</key>\n  <string>${v}</string></dict></plist>`;

  it("reads the app's version from /Applications or ~/Applications, macOS only", () => {
    assert.equal(plistShortVersion(plist("0.1.15")), "0.1.15");
    const files = { "/home/someone/Applications/DinoBot.app/Contents/Info.plist": plist("0.1.14") };
    const read = (f) => {
      if (!(f in files)) throw new Error("ENOENT");
      return files[f];
    };
    assert.equal(macDesktopAppVersion({ product: "DinoBot", home: "/home/someone", platform: "darwin", read }), "0.1.14");
    assert.equal(macDesktopAppVersion({ product: "DinoBot", home: "/home/someone", platform: "linux", read }), null);
    assert.equal(macDesktopAppVersion({ product: "DinoBot", home: "/nobody", platform: "darwin", read }), null);
  });

  it("one line only when the installed app is older than the new release", () => {
    const base = { product: "DinoBot", newVersion: "0.1.16", releaseRepo: "example-owner/example-repo" };
    assert.match(desktopAppHint({ ...base, desktopVersion: "0.1.15" }), /desktop app is 0\.1\.15; download 0\.1\.16 from https:\/\/github\.com\/example-owner\/example-repo\/releases\/tag\/v0\.1\.16/);
    assert.equal(desktopAppHint({ ...base, desktopVersion: "0.1.16" }), null);
    assert.equal(desktopAppHint({ ...base, desktopVersion: null }), null);
    assert.equal(desktopAppHint({ ...base, desktopVersion: "0.1.15", newVersion: "?" }), null);
  });
});
