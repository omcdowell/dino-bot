// The iOS simulator layer's parts that run anywhere, without a Mac: PNG coding, the screenshot
// comparison, the text-box check, the link proxy, deep links, the hierarchy reader, the flows, the
// steer fixture's manifest and the shell scripts' syntax. The layer itself runs on the Mac
// (test/ios-sim/run.sh; see test/ios-sim/README.md).
//   node --test test/ios-sim.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, readdirSync, existsSync, rmSync, mkdirSync, writeFileSync, utimesSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { describe, it } from "node:test";
import { decodePng, encodePng } from "./ios-sim/lib/png.mjs";
import { compareScreens } from "./ios-sim/lib/compare.mjs";
import { checkText, parseBounds } from "./ios-sim/lib/text-check.mjs";
import { startLinkProxy } from "./ios-sim/lib/link-proxy.mjs";
import { screenTexts } from "./ios-sim/lib/maestro.mjs";
import { chatUrl, encodeWorkspaceSegment, createSimulatorDriver } from "./ios-sim/lib/simulator-driver.mjs";
import { DRIVER_METHODS } from "./lab/driver/interface.mjs";
import { CHECKS, HOME_SHEETS, countArchivedSheets, showsTitle } from "./ios-sim/checks.mjs";
import { seedGroupChat, groupUrl, homeUrl, GROUP, ARCHIVED_BOT } from "./ios-sim/fixtures/group-chat.mjs";
import { seedChatSearch, CHAT_ID, DEEP_TEXT, QUERY } from "./ios-sim/fixtures/chat-search.mjs";

const DIR = join(import.meta.dirname, "ios-sim");
const REPO = join(import.meta.dirname, "..");

function image(w, h, fill) {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set([...fill(x, y), 255], (y * w + x) * 4);
  return { width: w, height: h, data };
}
const grey = (v) => () => [v, v, v];

describe("png", () => {
  it("round-trips pixels", () => {
    const img = image(7, 5, (x, y) => [x * 30, y * 50, (x + y) * 10]);
    const back = decodePng(encodePng(img));
    assert.equal(back.width, 7);
    assert.equal(back.height, 5);
    assert.deepEqual([...back.data], [...img.data]);
  });
});

describe("compareScreens", () => {
  const base = encodePng(image(40, 40, grey(200)));
  it("passes an identical image and small colour noise", () => {
    assert.equal(compareScreens(base, base).ok, true);
    assert.equal(compareScreens(base, encodePng(image(40, 40, grey(220)))).ok, true);
  });
  it("tolerates a one-pixel shift of an edge (anti-aliasing)", () => {
    const a = encodePng(image(40, 40, (x) => (x < 20 ? [0, 0, 0] : [255, 255, 255])));
    const b = encodePng(image(40, 40, (x) => (x < 21 ? [0, 0, 0] : [255, 255, 255])));
    assert.equal(compareScreens(a, b).ok, true);
  });
  it("fails a one-pixel line that appears or vanishes", () => {
    const line = encodePng(image(40, 40, (x) => (x === 20 ? [0, 0, 0] : [200, 200, 200])));
    assert.equal(compareScreens(base, line).ok, false);
    assert.equal(compareScreens(line, base).ok, false);
  });
  it("fails a changed block and writes a diff image", () => {
    const b = encodePng(image(40, 40, (x, y) => (x < 10 && y < 10 ? [0, 0, 0] : [200, 200, 200])));
    const r = compareScreens(base, b);
    assert.equal(r.ok, false);
    assert.ok(r.changed > 0 && r.diffPng);
    assert.equal(decodePng(r.diffPng).width, 40);
  });
  it("ignores changes inside a mask", () => {
    const b = encodePng(image(40, 40, (x, y) => (x < 10 && y < 10 ? [0, 0, 0] : [200, 200, 200])));
    assert.equal(compareScreens(base, b, { masks: [{ x: 0, y: 0, w: 0.25, h: 0.25 }] }).ok, true);
  });
  it("fails a size change", () => {
    const r = compareScreens(base, encodePng(image(40, 41, grey(200))));
    assert.equal(r.ok, false);
    assert.match(r.reason, /size/);
  });
});

const node = (text, bounds, children = [], id = "") => ({ attributes: { text, bounds, "resource-id": id }, children });
const screen = (...children) => node("", "[0,0][400,800]", children);

describe("text check", () => {
  it("parses both bounds forms", () => {
    assert.deepEqual(parseBounds("[1,2][30,40]"), { x1: 1, y1: 2, x2: 30, y2: 40 });
    assert.deepEqual(parseBounds({ x: 1, y: 2, width: 3, height: 4 }), { x1: 1, y1: 2, x2: 4, y2: 6 });
  });
  it("a clean screen has no issues", () => {
    const r = checkText({ hierarchy: screen(node("", "[20,100][380,200]", [node("Hello there", "[30,110][200,140]")])) });
    assert.deepEqual(r.issues, []);
    assert.equal(r.nodes, 1);
  });
  it("finds a frame wider than its parent and one cut by the screen edge", () => {
    const r = checkText({
      hierarchy: screen(node("", "[20,100][300,200]", [node("Too wide for the card", "[30,110][340,140]")]), node("Off the edge", "[300,300][460,330]")),
    });
    assert.deepEqual(r.issues.map((i) => i.kind).sort(), ["offscreen", "wider"]);
  });
  it("finds drawn text clipped at the frame edge, and truncated text", () => {
    const hierarchy = screen(
      node("", "[0,0][400,800]", [
        node("A very long settings label that does not fit", "[20,100][200,130]", [], "clip"),
        node("Another long label that ends in dots", "[20,200][200,230]", [], "dots"),
      ]),
    );
    const ocr = {
      lines: [
        { text: "A very long settings", confidence: 1, box: { x: 0.06, y: 0.127, w: 0.44, h: 0.03 } },
        { text: "Another long lab...", confidence: 1, box: { x: 0.06, y: 0.252, w: 0.4, h: 0.03 } },
      ],
    };
    const r = checkText({ hierarchy, ocr });
    assert.deepEqual(r.issues.map((i) => `${i.kind}:${i.id}`).sort(), ["clipped:clip", "truncated:dots"]);
  });
  it("drawn text past the trailing edge is wider; an icon or padding before it is not", () => {
    // "Worked for 1s" on iOS: Vision's box takes in the copy icon on the left (seen on the first run).
    const hierarchy = screen(node("", "[0,0][400,800]", [
      node("Worked for 1s", "[46,586][128,598]", [], "icon"),
      node("Runs past its box", "[20,200][120,230]", [], "over"),
    ]));
    const ocr = {
      lines: [
        { text: "Worked for 1s", confidence: 1, box: { x: 0.047, y: 0.733, w: 0.275, h: 0.016 } },
        { text: "Runs past its box", confidence: 1, box: { x: 0.05, y: 0.252, w: 0.3, h: 0.03 } },
      ],
    };
    const r = checkText({ hierarchy, ocr });
    assert.deepEqual(r.issues.map((i) => `${i.kind}:${i.id}`), ["wider:over"]);
  });
  it("an icon drawn after the text and read as a symbol is not wider; real overflow still is", () => {
    // A message time and its delivery tick: Vision read the tick as "~" ("01:09 ~") and its line box
    // ran over the tick, so the time looked 8 pt wider than its frame on every run (steer-order).
    const hierarchy = screen(node("", "[0,0][400,800]", [
      node("01:09", "[294,552][328,566]", [], "time"),
      node("Done.", "[20,300][60,316]", [], "dot"),
      node("12:30 too long", "[20,400][60,416]", [], "over"),
    ]));
    const ocr = {
      lines: [
        { text: "01:09 ~", confidence: 1, box: { x: 0.7315, y: 0.6926, w: 0.1457, h: 0.0159 } },
        // Punctuation that is the element's own text counts in full.
        { text: "Done.", confidence: 1, box: { x: 0.05, y: 0.377, w: 0.18, h: 0.018 } },
        // A trailing symbol does not hide text that runs past its frame.
        { text: "12:30 too long ~", confidence: 1, box: { x: 0.05, y: 0.502, w: 0.4, h: 0.018 } },
      ],
    };
    const r = checkText({ hierarchy, ocr });
    assert.deepEqual(r.issues.map((i) => `${i.kind}:${i.id}`).sort(), ["wider:dot", "wider:over"]);
  });
  it("a line box that runs on over the next element on the row (a tick icon) is not wider", () => {
    // r10-drained: Vision read "04:09" alone, but its box covered the tick 8 pt to its right.
    const row = (y) => `[261,${y}][382,${y + 24}]`;
    const hierarchy = screen(node("", "[0,0][400,800]", [
      node("", row(322), [node("04:09", "[261,326][298,342]", [], "time"), node("Agent has it", "[306,326][324,342]", [], "tick")]),
      // Nothing beside it: drawn text past the frame is still wider.
      node("", row(522), [node("04:10", "[261,526][298,542]", [], "lone")]),
    ]));
    const ocr = {
      lines: [
        { text: "04:09", confidence: 1, box: { x: 0.6467, y: 0.4085, w: 0.1514, h: 0.0189 } },
        { text: "04:10", confidence: 1, box: { x: 0.6467, y: 0.6585, w: 0.1514, h: 0.0189 } },
      ],
    };
    const r = checkText({ hierarchy, ocr });
    assert.deepEqual(r.issues.map((i) => `${i.kind}:${i.id}`), ["wider:lone"]);
  });
  it("a text declared one line (testID …-one-line) may end in an ellipsis; a real cut-off label still fails", () => {
    // The home group row's preview (home-sheet-*): React Native puts the testID on the outer view
    // and repeats the text, without the id, on the element inside it, which is the one OCR matches.
    const preview = "Alpha: The print file is ready at mockups/print/clock-a1.3mf, and the page waits on your answers.";
    const hierarchy = screen(node("", "[0,0][400,800]", [
      node(preview, "[86,169][386,187]", [node(preview, "[86,169][386,187]")], "bots-group-preview-alarm-clock-one-line"),
      // Not declared: the same ellipsis is a finding.
      node("A settings label that should be read in full", "[20,300][200,318]", [node("A settings label that should be read in full", "[20,300][200,318]")], "settings-label"),
      // Declared, but cut by the box with no ellipsis: still clipped.
      node("Declared one line but cut by its box", "[20,400][200,418]", [], "cut-one-line"),
      // A child with other text does not inherit the declaration.
      node("Outer one-line row", "[20,500][380,540]", [node("Inner label that runs on and on", "[20,520][200,538]", [], "inner")], "row-one-line"),
    ]));
    const ocr = {
      lines: [
        { text: "Alpha: The print file is ready at mockups/...", confidence: 1, box: { x: 0.2145, y: 0.2111, w: 0.7287, h: 0.0225 } },
        { text: "A settings label that sh...", confidence: 1, box: { x: 0.05, y: 0.3756, w: 0.44, h: 0.0225 } },
        { text: "Declared one line but cut", confidence: 1, box: { x: 0.05, y: 0.5006, w: 0.45, h: 0.0225 } },
        { text: "Inner label that runs...", confidence: 1, box: { x: 0.05, y: 0.6506, w: 0.44, h: 0.0225 } },
      ],
    };
    const r = checkText({ hierarchy, ocr });
    assert.deepEqual(r.issues.map((i) => `${i.kind}:${i.id}`).sort(), ["clipped:cut-one-line", "truncated:", "truncated:inner"]);
    assert.equal(r.issues.find((i) => i.kind === "truncated" && !i.id).text, "A settings label that should be read in full");
    assert.deepEqual(r.waived.map((w) => [w.kind, w.text.slice(0, 5), w.reason]), [["truncated", "Alpha", "one line by design (testID ends in -one-line)"]]);
    assert.ok(r.issues.every((i) => !("oneLine" in i)));
  });
  it("an allow entry waives a finding with its reason", () => {
    const r = checkText({ hierarchy: screen(node("Off the edge", "[300,300][460,330]", [], "ticker")), allow: [{ id: "^ticker$", reason: "scrolls" }] });
    assert.deepEqual(r.issues, []);
    assert.equal(r.waived[0].reason, "scrolls");
  });
});

describe("hierarchy reader and deep links", () => {
  it("screenTexts returns leaf texts top to bottom", () => {
    const t = screenTexts(screen(node("row", "[0,300][400,340]", [node("second", "[0,310][100,330]")]), node("first", "[0,100][100,120]")));
    assert.deepEqual(t.map((x) => x.text), ["first", "second"]);
  });
  it("chatUrl encodes the workspace and agent as the app's router expects", () => {
    assert.equal(encodeWorkspaceSegment("wks_1"), "wks_1");
    assert.equal(encodeWorkspaceSegment("/a b"), `b64_${Buffer.from("/a b").toString("base64url")}`);
    assert.equal(chatUrl({ scheme: "app", serverId: "srv_1", workspaceId: "wks_1", agentId: "a1" }), "app://h/srv_1/workspace/wks_1?open=agent%3Aa1");
  });
});

describe("link proxy", () => {
  it("holds traffic and new connections while down, delivers them after up, cut resets", async () => {
    const echo = net.createServer((s) => s.pipe(s));
    await new Promise((r) => echo.listen(0, "127.0.0.1", r));
    const proxy = await startLinkProxy({ targetPort: echo.address().port });
    const connect = () => new Promise((r) => { const s = net.connect(proxy.port, "127.0.0.1", () => r(s)); });
    const nextData = (s) => new Promise((r) => s.once("data", (d) => r(String(d))));
    try {
      const a = await connect();
      a.write("one");
      assert.equal(await nextData(a), "one");
      proxy.down();
      let got = null;
      const pending = nextData(a).then((d) => { got = d; return d; });
      a.write("two");
      const b = await connect();
      const pendingB = nextData(b);
      b.write("three");
      // Down: a round trip on a separate, direct connection to the echo server completes while the
      // proxied bytes stay held.
      const direct = await new Promise((r) => { const s = net.connect(echo.address().port, "127.0.0.1", () => r(s)); });
      direct.write("x");
      await nextData(direct);
      direct.destroy();
      assert.equal(got, null);
      proxy.up();
      assert.equal(await pending, "two");
      assert.equal(await pendingB, "three");
      const closed = new Promise((r) => a.once("close", r));
      a.on("error", () => {});
      b.on("error", () => {});
      proxy.cut();
      await closed;
      b.destroy();
    } finally {
      await proxy.close();
      await new Promise((r) => echo.close(r));
    }
  });
});

describe("simulator driver", () => {
  it("has every journey method, given fakes", () => {
    const d = createSimulatorDriver({
      observer: {},
      maestro: { flow: async () => ({ ok: true, out: "" }), hierarchy: async () => ({}), idle: async () => {} },
      simctl: {},
      link: {},
      scheme: "app",
      appId: "x",
      serverId: "s",
      proxyPort: 1,
      cwd: ".",
    });
    for (const m of DRIVER_METHODS) assert.equal(typeof d[m], "function", m);
  });
  it("the release checks are the ones the release needs", () => {
    assert.deepEqual(CHECKS.map((c) => c.id), ["steer-order", "phone-store", "mermaid", "group-chat", "usage-sheet-keyboard", "home-sheets", "reconnect-timing", "chat-search-history"]);
  });
  it("home-sheets: counts one sheet per drawn title and archived row", () => {
    const line = (text) => ({ text, confidence: 1, box: { x: 0, y: 0, w: 1, h: 1 } });
    // The reported screen: two sheets visible, the bot row drawn in each; the menu entry is closed.
    assert.deepEqual(countArchivedSheets([line("Archived"), line("Delta"), line("Unarchive"), line("Archived "), line("Delta")], "Delta"), { titles: 2, rows: 2 });
    assert.deepEqual(countArchivedSheets([line("Archived"), line("Archived bots and group chats are hidden"), line("Delta")], "Delta"), { titles: 1, rows: 1 });
    assert.deepEqual(countArchivedSheets([line("Alpha"), line("Alarm Clock")], "Delta"), { titles: 0, rows: 0 });
  });
  it("home-sheets: each \"⋯\" entry is found by its sheet's title, not by a longer line", () => {
    const line = (text) => ({ text, confidence: 1, box: { x: 0, y: 0, w: 1, h: 1 } });
    assert.deepEqual(HOME_SHEETS.map((s) => s.id), ["archived", "new-bot", "new-group"]);
    const [archived, newBot, newGroup] = HOME_SHEETS;
    assert.equal(showsTitle([line("New bot ")], newBot.title), true);
    assert.equal(showsTitle([line("New group chat")], newGroup.title), true);
    assert.equal(showsTitle([line("Archived bots and group chats are hidden")], archived.title), false);
    assert.equal(showsTitle([line("Alpha")], newBot.title), false);
  });
  it("group-chat: the fixture is a valid group of bots with a ledger, opened by a plugin surface link", () => {
    const dir = join(REPO, ".test-tmp-ios-sim-group");
    rmSync(dir, { recursive: true, force: true });
    try {
      const env = seedGroupChat(dir);
      for (const k of ["PASEO_BOTS_ROOT", "PASEO_BOTS_ROOMS", "XDG_STATE_HOME"]) assert.ok(env[k].startsWith(dir), k);
      const groups = JSON.parse(readFileSync(join(env.PASEO_BOTS_ROOT, ".groups.json"), "utf8")).groups;
      assert.deepEqual(groups.map((g) => g.id), [GROUP.id]);
      // The plugin refuses a member without an OptChat profile (server/rooms/groups.ts).
      for (const m of groups[0].members) assert.ok(readFileSync(join(env.PASEO_BOTS_ROOT, m, ".optchat-profile"), "utf8").trim(), m);
      const lines = readFileSync(join(env.PASEO_BOTS_ROOMS, GROUP.id, "room.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.ok(lines.length >= 3 && lines.every((l) => l.group === GROUP.id));
      assert.equal(groupUrl({ scheme: "app", serverId: "srv_x" }), "app://h/srv_x/plugin/bots/surface/group?param.groupId=alarm-clock&param.name=Alarm%20Clock");
      // home-sheets: one archived bot, outside the group, with a profile like the others.
      const home = JSON.parse(readFileSync(join(env.PASEO_BOTS_ROOT, ".home.json"), "utf8"));
      assert.deepEqual(Object.keys(home.archived), [`bot:${ARCHIVED_BOT.id}`]);
      assert.ok(!groups[0].members.includes(ARCHIVED_BOT.id));
      assert.ok(readFileSync(join(env.PASEO_BOTS_ROOT, ARCHIVED_BOT.id, ".optchat-profile"), "utf8").trim());
      assert.equal(homeUrl({ scheme: "app", serverId: "srv_x" }), "app://h/srv_x/plugin/bots/surface/home");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("chat-search-history: the words are in a group bot's log, older than a chat replays, and its chat is archived", () => {
    const dir = join(REPO, ".test-tmp-ios-sim-search");
    rmSync(dir, { recursive: true, force: true });
    try {
      const bots = seedGroupChat(join(dir, "group")).PASEO_BOTS_ROOT;
      const daemonHome = join(dir, "daemon-home");
      const env = seedChatSearch({ dir: join(dir, "search"), daemonHome, botsRoot: bots });
      const record = JSON.parse(readFileSync(join(daemonHome, "agents", `${CHAT_ID}.json`), "utf8"));
      const bot = record.persistence.metadata.pluginProviderPersistence.data.bot;
      assert.equal(record.provider, "optchat-cc");
      assert.ok(record.archivedAt);
      assert.equal(record.persistence.sessionId, `plugin:${JSON.stringify(record.persistence.metadata.pluginProviderPersistence)}`);
      assert.ok(!new RegExp(QUERY, "i").test(record.title), "found by message, not by title");
      // The bot is one of the group's (its profile is the bot's id): the home screen is unchanged.
      assert.equal(readFileSync(join(bots, bot, ".optchat-profile"), "utf8").trim(), bot);
      const main = join(env.OPTCHAT_HOME, "profiles", bot, "main");
      const entries = readdirSync(main).sort().flatMap((f) => readFileSync(join(main, f), "utf8").trim().split("\n").map((l) => JSON.parse(l)));
      assert.equal(entries.length, 1200);
      const at = entries.findIndex((e) => e.text === DEEP_TEXT);
      // A reopened chat replays the newest 400 entries (CcEngine.recent): the words are older.
      assert.ok(at >= 0 && at < entries.length - 400 && entries[at].kind === "talk", String(at));
      assert.ok(new RegExp(QUERY, "i").test(DEEP_TEXT));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("flows, fixture and scripts", () => {
  it("every flow the layer runs exists and its test ids are in the app or the bots plugin", () => {
    const flows = readdirSync(join(DIR, "flows")).filter((f) => f.endsWith(".yaml"));
    const code = ["lib/simulator-driver.mjs", "checks.mjs", "run-layer.mjs"].map((f) => readFileSync(join(DIR, f), "utf8")).join("\n");
    for (const name of new Set([...code.matchAll(/flow\("([\w-]+)"/g)].map((m) => m[1]))) assert.ok(flows.includes(`${name}.yaml`), name);
    const app = join(REPO, "paseo", "packages", "app", "src");
    if (!existsSync(app)) return;
    const ids = new Set(flows.flatMap((f) => [...readFileSync(join(DIR, "flows", f), "utf8").matchAll(/\bid: "([\w-]+)"/g)].map((m) => m[1])));
    // The app and the bots plugin's screens (the group screen's composer is the plugin's).
    const roots = [app, join(REPO, "plugins", "bots", "client")].filter((d) => existsSync(d));
    const src = execFileSync("grep", ["-rhoE", "testID(=|: )\"[a-z0-9-]+\"", ...roots], { encoding: "utf8" });
    for (const id of ids) assert.match(src, new RegExp(`testID(=|: )"${id}"`), `testID ${id} not in the app`);
  });
  it("the steer fixture is a directory plugin with an icon file and no imports", () => {
    const dir = join(DIR, "fixtures", "steer-order-plugin");
    const manifest = JSON.parse(readFileSync(join(dir, "paseo-plugin.json"), "utf8"));
    assert.equal(manifest.id, "ios-sim-steer-fixture");
    const src = readFileSync(join(dir, "index.server.ts"), "utf8");
    assert.doesNotMatch(src, /^import /m);
    const icon = src.match(/icon: "([^"]+)"/)[1];
    assert.ok(existsSync(join(dir, icon)), "the provider icon must be a file, or the plugin stops at load");
  });
  it("the shell scripts parse", () => {
    for (const f of ["run.sh", "mac/run-on-mac.sh", "mac/prune.sh", "mac/nightly.sh", "mac/install-nightly.sh", "mac/uninstall-nightly.sh"]) {
      execFileSync("bash", ["-n", join(DIR, f)]);
    }
  });
  it("the run uses one fixed tree path, so paths the app shows match the baselines", () => {
    // 10 Dec: the tree lived at src/<stamp>; the Plugins page shows a plugin's directory, so the
    // home screen differed on every run.
    const s = readFileSync(join(DIR, "mac", "run-on-mac.sh"), "utf8");
    const lock = s.indexOf('step "build lock taken');
    const sync = s.indexOf('rsync -a --delete --exclude node_modules "$SRC/" "$STABLE/"');
    assert.ok(lock > 0 && sync > lock, "the tree is synced to the fixed path only once the lock is held");
    assert.match(s, /STABLE="\$ROOT\/tree"/);
    assert.ok(sync < s.indexOf("build/pnpm.sh\" install"), "before anything is built or run from it");
  });
  it("the run reuses one checkout and removes the tree it was sent", () => {
    // 11 Dec: every failed run kept its own 2.6 GB tree (own node_modules) in src/: 46 in two days.
    const s = readFileSync(join(DIR, "mac", "run-on-mac.sh"), "utf8");
    assert.doesNotMatch(s, /rm -rf "\$STABLE"/, "the fixed checkout (and its node_modules) stays between runs");
    assert.doesNotMatch(s, /mv "\$SRC"/);
    const exit = s.slice(s.indexOf("on_exit() {"), s.indexOf("trap on_exit EXIT"));
    assert.match(exit, /rm -rf "\$IN_SRC"/, "the sent tree goes on every exit");
    assert.match(s, /case "\$IN_SRC" in "\$ROOT"\/src\/\?\*\)/, "only a tree under <root>/src/ is removed");
    const cleanup = s.slice(s.indexOf("cleanup() {"), s.indexOf("CLEANUP=1"));
    assert.ok(cleanup.indexOf("$PRUNE") > 0 && cleanup.indexOf("$PRUNE") < cleanup.indexOf('rm -f "$LOCK"'), "pruning runs while the lock is held");
    assert.match(readFileSync(join(DIR, "mac", "nightly.sh"), "utf8"), /rm -rf "\$SRC"/);
  });
  it("prune.sh keeps the newest runs and removes the rest", () => {
    const root = join(REPO, ".test-tmp-ios-sim-prune");
    rmSync(root, { recursive: true, force: true });
    const now = Date.now() / 1000;
    const day = 86400;
    const dir = (p, ageDays, files = {}) => {
      mkdirSync(join(root, p), { recursive: true });
      for (const [f, c] of Object.entries(files)) writeFileSync(join(root, p, f), c);
      utimesSync(join(root, p), now - ageDays * day, now - ageDays * day);
    };
    try {
      // src: 6 old trees, one young (a run waiting for the lock), one excepted (the current run).
      for (let i = 1; i <= 6; i++) dir(`ios-sim/src/old${i}`, 10 + i, { COMMIT: "x" });
      dir("ios-sim/src/waiting", 0.1);
      dir("ios-sim/src/current", 20);
      // results: 25 failed (old), the newest pass is older than all of them, one still running.
      for (let i = 1; i <= 25; i++) dir(`ios-sim/results/r${String(i).padStart(2, "0")}`, 2 + i, { exit: "1\n" });
      dir("ios-sim/results/pass", 40, { exit: "0\n" });
      dir("ios-sim/results/oldpass", 50, { exit: "0\n" });
      dir("ios-sim/results/running", 0.01);
      for (const k of ["tree", "derived-data", "baselines", "bin"]) dir(`ios-sim/${k}`, 60);
      // dd: 5 build DerivedData folders and one that is not ours.
      for (let i = 1; i <= 5; i++) dir(`dd/dinobot-b${i}`, 10 - i);
      dir("dd/flint-thing", 90);
      const run = (extra = []) =>
        spawnSync("bash", [join(DIR, "mac", "prune.sh"), "--root", join(root, "ios-sim"), "--dd", join(root, "dd"), "--except", join(root, "ios-sim/src/current"), ...extra], { encoding: "utf8" });
      const ls = (p) => readdirSync(join(root, p)).sort();

      let r = run(["--dry-run"]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /prune: .*src\/old6/);
      assert.equal(ls("ios-sim/src").length, 8, "dry run removes nothing");

      r = run();
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(ls("ios-sim/src"), ["current", "old1", "old2", "waiting"], "newest 3 (waiting, old1, old2), the young one and the excepted one stay");
      const results = ls("ios-sim/results");
      assert.equal(results.length, 21, results.join(" "));
      assert.ok(results.includes("running") && results.includes("pass"), "the running one and the newest pass stay");
      assert.ok(!results.includes("oldpass") && !results.includes("r25") && results.includes("r19"));
      assert.deepEqual(ls("dd"), ["dinobot-b3", "dinobot-b4", "dinobot-b5", "flint-thing"], "newest 3 build DerivedData; others' folders untouched");
      assert.deepEqual(ls("ios-sim"), ["baselines", "bin", "derived-data", "results", "src", "tree"]);

      r = run();
      assert.equal(r.stdout, "", "a second run has nothing left to remove");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("following a run still in progress is a successful poll, not a lost Mac", () => {
    // 10 Dec: the poll ended in `[ -f exit ] && ...`, so it exited 1 until the run finished; every
    // poll counted as "Mac unreachable", its log lines were dropped, and after an hour (lock wait +
    // build) run.sh gave up although the Mac was fine.
    const follow = readFileSync(join(DIR, "run.sh"), "utf8").match(/^FOLLOW='(.*)'$/m)[1];
    const dir = join(REPO, ".test-tmp-ios-sim-follow");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(join(dir, "console.log"), "one\ntwo\n");
      const poll = (seen) => spawnSync("bash", ["-c", `SEEN=${seen}; ${follow}`], { cwd: dir, encoding: "utf8" });
      let r = poll(0);
      assert.equal(r.status, 0, "running: the poll succeeds");
      assert.equal(r.stdout, "one\ntwo\n@@seen 2\n");
      r = poll(2);
      assert.equal(r.status, 0);
      assert.equal(r.stdout, "@@seen 2\n", "only new lines");
      writeFileSync(join(dir, "exit"), "1\n");
      r = poll(2);
      assert.equal(r.status, 0);
      assert.match(r.stdout, /^@@exit 1$/m, "finished: the exit code is read");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("the nightly agent is removable by the documented steps", () => {
    const un = readFileSync(join(DIR, "mac", "uninstall-nightly.sh"), "utf8");
    assert.match(un, /launchctl bootout/);
    assert.match(un, /local\.dinobot\.ios-sim-nightly\.plist/);
    assert.match(readFileSync(join(DIR, "README.md"), "utf8"), /uninstall-nightly\.sh/);
  });
});
