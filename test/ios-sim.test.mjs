// The iOS simulator layer's parts that run anywhere, without a Mac: PNG coding, the screenshot
// comparison, the text-box check, the link proxy, deep links, the hierarchy reader, the flows, the
// steer fixture's manifest and the shell scripts' syntax. The layer itself runs on the Mac
// (test/ios-sim/run.sh; see test/ios-sim/README.md).
//   node --test test/ios-sim.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, readdirSync, existsSync, rmSync, mkdirSync, writeFileSync, utimesSync, statSync } from "node:fs";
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
import { CHECKS, HOME_SHEETS, LONG_HOST_NAME, botChipProblems, composerHeight, composerRowOverlaps, countArchivedSheets, countDictationResumes, dictationEnv, dictationFailuresInDeviceLog, judgeDictationOutcome, lastMessageClearsComposer, outageIndicatorProblems, showsTitle } from "./ios-sim/checks.mjs";
import { seedBotChat, BOT_CHAT_ID, BOT_CHAT_LABEL } from "./ios-sim/fixtures/bot-chat.mjs";
import { seedGroupChat, groupUrl, homeUrl, GROUP, ARCHIVED_BOT } from "./ios-sim/fixtures/group-chat.mjs";
import { seedChatSearch, AGY_CHAT_ID, CHAT_ID, DEEP_TEXT, DROP_QUERY, DROP_TEXT, QUERY } from "./ios-sim/fixtures/chat-search.mjs";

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
  it("a status dot read into the line does not hide the ellipsis", () => {
    // A group row with an unread dot on iOS: OCR reads "…mocku... •" as one line.
    const hierarchy = screen(node("", "[0,0][400,800]", [node("Another long label that ends in dots", "[20,200][200,230]", [], "row")]));
    const ocr = { lines: [{ text: "Another long lab... •", confidence: 1, box: { x: 0.06, y: 0.252, w: 0.44, h: 0.03 } }] };
    assert.deepEqual(checkText({ hierarchy, ocr }).issues.map((i) => i.kind), ["truncated"]);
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
  describe("a chevron read into a one-line banner (offline-banner-long-host, after-3)", () => {
    // The real screen: the banner's text node ends in "…" at its frame, and Vision read the
    // banner's chevron into the line ("... f... >").
    const TEXT = "Reconnecting to Build host with a rather long name for the offline banner check…";
    const a11y = (accessibilityText, bounds, children = [], id = "") => ({ attributes: { accessibilityText, text: "", bounds, "resource-id": id }, children });
    const hierarchy = node("", "[0,0][402,874]", [
      a11y(`${TEXT}. Open network status`, "[0,116][402,148]", [
        a11y(TEXT, "[34,124][361,139]", [a11y(TEXT, "[34,124][361,139]")], "connection-banner-text-one-line"),
      ], "connection-banner"),
    ]);
    const box = { w: 0.9305993834538248, y: 0.14530892455005695, h: 0.016028284935620363, x: 0.03154573398232673 };
    const line = (text) => ({ lines: [{ text, box, confidence: 1 }] });
    it("an ellipsis before the chevron is truncated, and waived for the one-line banner", () => {
      const r = checkText({ hierarchy, ocr: line("Reconnecting to Build host with a rather long name f... >") });
      assert.deepEqual(r.issues, []);
      assert.deepEqual(r.waived.map((i) => i.kind), ["truncated"]);
    });
    it("the same line cut with no ellipsis, chevron after it, is clipped", () => {
      const r = checkText({ hierarchy, ocr: line("Reconnecting to Build host with a rather long name f >") });
      assert.ok(r.issues.some((i) => i.kind === "clipped"), JSON.stringify(r.issues));
      assert.deepEqual(r.waived, []);
    });
    it("own text that ends in \">\" keeps it", () => {
      const own = node("", "[0,0][402,874]", [node("Open the next step >", "[34,124][250,139]", [], "step")]);
      const ocr = { lines: [{ text: "Open the next step >", confidence: 1, box: { x: 0.0846, y: 0.1453, w: 0.53, h: 0.016 } }] };
      assert.deepEqual(checkText({ hierarchy: own, ocr }).issues, []);
      const cut = node("", "[0,0][402,874]", [node("Open the next step > and more", "[34,124][250,139]", [], "step")]);
      const r = checkText({ hierarchy: cut, ocr: { lines: [{ ...ocr.lines[0], text: "Open the next step >" }] } });
      assert.deepEqual(r.issues.map((i) => i.kind), ["clipped"]);
    });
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
    assert.deepEqual(CHECKS.map((c) => c.id), ["steer-order", "phone-store", "mermaid", "group-chat", "usage-sheet-keyboard", "home-sheets", "codex-picker", "reconnect-timing", "chat-search-history", "chat-search-drop", "dictation-restart", "group-dictation-restart", "composer-overlap", "offline-banner"]);
  });
  // A Maestro tree node: bounds "[x1,y1][x2,y2]" in points.
  const el = (id, [x1, y1, x2, y2], children = [], text = "") => ({ attributes: { "resource-id": id, bounds: `[${x1},${y1}][${x2},${y2}]`, ...(text ? { accessibilityText: text } : {}) }, children });
  /** The composer of the report at iPhone 16 Pro width: field above, toolbar row at y 780-808. */
  const composer = (menuX2) =>
    el("", [0, 0, 402, 874], [
      el("message-input-root", [16, 700, 386, 816], [
        el("", [28, 708, 374, 760], [], "Message agent..."),
        el("message-input-attach-button", [22, 780, 50, 808]),
        el("bots-chat-menu", [54, 780, menuX2, 808], [el("", [76, 784, menuX2 - 20, 804], [], BOT_CHAT_LABEL)]),
        el("context-window-meter", [278, 780, 306, 808]),
        el("", [310, 780, 338, 808], [], "Dictate"),
        el("message-input-submit", [346, 780, 374, 808]),
      ]),
    ]);
  /** The agent chat during an outage (OB1): the banner above the timeline, the panel's toast slot below. */
  const outage = (bannerText, { toast = false } = {}) =>
    el("", [0, 0, 402, 874], [
      el("connection-banner", [0, 120, 402, 150], [el("connection-banner-text-one-line", [12, 126, 330, 144], [], bannerText)]),
      ...(toast ? [el("agent-reconnecting-toast", [100, 640, 302, 676], [], "Reconnecting to host")] : []),
    ]);
  it("offline-banner: one plain banner passes; the toast with it, a raw OS error or no banner fails (OB1)", () => {
    assert.deepEqual(outageIndicatorProblems(outage(`Reconnecting to ${LONG_HOST_NAME}…`)), []);
    // The v0.1.28 train's screen: the raw error in the banner and the pill drawn over it.
    const before = outageIndicatorProblems(outage("Someone's MacBook Pro: Offline: The operation couldn’t be completed. Socket is not connected", { toast: true }));
    assert.equal(before.length, 2);
    assert.match(before.join("\n"), /toast is drawn with/);
    assert.match(before.join("\n"), /raw error/);
    assert.deepEqual(outageIndicatorProblems(el("", [0, 0, 402, 874])), ["no connection banner on screen"]);
  });
  it("composer-overlap: a model menu running under the ring and the mic is named, with each control it is under", () => {
    // Before the fix: the menu keeps the label's full width (to x 360) and runs under three buttons.
    const r = composerRowOverlaps(composer(360), { menuId: "bots-chat-menu" });
    assert.deepEqual(r.problems.map((p) => p.split(" ")[0]), ['"context-window-meter"', '"Dictate"', '"message-input-submit"']);
    assert.ok(!r.problems.some((p) => /Message agent|attach/.test(p)), "the field above and the attach button beside it are not under the menu");
  });
  it("composer-overlap: a menu that ends before the right-hand buttons passes; one squeezed to nothing or missing fails", () => {
    assert.deepEqual(composerRowOverlaps(composer(274), { menuId: "bots-chat-menu" }).problems, []);
    assert.match(composerRowOverlaps(composer(80), { menuId: "bots-chat-menu" }).problems.join(), /under 60 pt/);
    assert.match(composerRowOverlaps(el("", [0, 0, 402, 874], [el("message-input-root", [16, 700, 386, 816])]), { menuId: "bots-chat-menu" }).problems.join(), /no bots-chat-menu/);
  });
  it("composer-overlap: on the flat hierarchy iOS gives (buttons beside the composer's root, not in it), the overlap is still found", () => {
    // The before-fix screen from the simulator: the menu to x 341, the ring, Dictate and Voice siblings of the root.
    const flat = (menuX2) =>
      el("", [0, 0, 402, 874], [
        el("message-input-root", [16, 736, 386, 824]),
        el("", [29, 745, 373, 775], [], "Message agent... Message, @files, /commands"),
        el("message-input-attach-button", [23, 787, 51, 815], [], "Add attachment"),
        el("bots-chat-menu", [51, 790, menuX2, 815], [], "Engine and model"),
        el("context-window-meter", [283, 787, 311, 815], [], "Context window: No context data"),
        el("", [315, 787, 343, 815], [], "Start dictation"),
        el("", [351, 787, 379, 815], [], "Enable Voice mode"),
      ]);
    assert.deepEqual(composerRowOverlaps(flat(341), { menuId: "bots-chat-menu" }).problems.map((p) => p.split(" ")[0]), ['"context-window-meter"', '"Start']);
    assert.deepEqual(composerRowOverlaps(flat(283), { menuId: "bots-chat-menu" }).problems, []);
  });
  it("composer-overlap: the bot chat's menu passes as a 28 pt chip beside the ring; a row-high label, the old engine words or a second model menu fail", () => {
    assert.deepEqual(botChipProblems(composer(200)).problems, []);
    const tall = el("", [0, 0, 402, 874], [el("message-input-root", [16, 700, 386, 816], [el("bots-chat-menu", [54, 760, 200, 808])])]);
    assert.match(botChipProblems(tall).problems.join(), /48 pt high/);
    const long = el("", [0, 0, 402, 874], [el("message-input-root", [16, 700, 386, 816], [el("bots-chat-menu", [54, 780, 200, 808], [], "Claude Code · claude-opus-5-5 · medium")])]);
    assert.match(botChipProblems(long).problems.join(), /spells the engine out/);
    const two = el("", [0, 0, 402, 874], [el("message-input-root", [16, 700, 386, 816], [el("bots-chat-menu", [54, 780, 150, 808]), el("combined-model-selector", [154, 780, 260, 808])])]);
    assert.match(botChipProblems(two).problems.join(), /two model menus/);
    assert.match(botChipProblems(el("", [0, 0, 402, 874], [el("message-input-root", [16, 700, 386, 816])])).problems.join(), /no bots-chat-menu/);
    assert.equal(composerHeight(composer(200)), 116);
    assert.equal(composerHeight(el("", [0, 0, 402, 874])), null);
  });
  it("composer-overlap: the last message must end above the composer, at the chat's bottom", () => {
    const screen = (msgY2, button = false) =>
      el("", [0, 0, 402, 874], [
        el("", [16, 400, 386, msgY2], [], "Make sure it works, up to the end of the long prompt"),
        ...(button ? [el("scroll-to-bottom-button", [177, 620, 225, 668])] : []),
        el("message-input-root", [16, 700, 386, 816]),
      ]);
    assert.deepEqual(lastMessageClearsComposer(screen(690), [/the end of the long prompt/]), []);
    assert.match(lastMessageClearsComposer(screen(730), [/the end of the long prompt/]).join(), /under the composer's top/);
    assert.match(lastMessageClearsComposer(screen(690, true), [/the end of the long prompt/]).join(), /not at its bottom/);
    assert.match(lastMessageClearsComposer(screen(690), [/the end of the reply/]).join(), /no text matching/);
  });
  it("composer-overlap: the fixture is a closed Claude Code bot chat on the reported model, on a stub claude", () => {
    const dir = join(REPO, ".test-tmp-ios-sim-bot-chat");
    rmSync(dir, { recursive: true, force: true });
    try {
      const env = seedBotChat({ dir: join(dir, "fixture"), daemonHome: join(dir, "home"), botsRoot: join(dir, "bots") });
      const rec = JSON.parse(readFileSync(join(dir, "home", "agents", `${BOT_CHAT_ID}.json`), "utf8"));
      assert.equal(rec.provider, "optchat-cc");
      // Not alpha: chat-search-history's archived chat and log are alpha's, and a live alpha chat takes the hit.
      assert.deepEqual(rec.labels, { bot: "bravo" });
      assert.equal(rec.cwd, join(dir, "bots", "bravo"));
      assert.notEqual(rec.labels.bot, JSON.parse(readFileSync(join(DIR, "..", "..", "test", "ios-sim", "fixtures", "chat-search.mjs"), "utf8").match(/const BOT = ("\w+")/)[1]));
      assert.equal(rec.lastStatus, "closed");
      assert.deepEqual([rec.config.model, rec.config.thinkingOptionId], ["claude-opus-5-5", "medium"]);
      assert.equal(BOT_CHAT_LABEL, "Opus 5.5 Medium");
      assert.equal(rec.archivedAt, undefined);
      // A UUID: opening the chat resumes it (the daemon resumes only those).
      assert.match(rec.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      // Idle-stop stays on (its default): a resumed quiet chat starts no Claude Code.
      assert.doesNotMatch(readFileSync(join(DIR, "run-layer.mjs"), "utf8"), /DINOBOT_ENGINE_IDLE_MINUTES/);
      // The plugin's claude is a stub that only exits non-zero.
      assert.equal(env.DINOBOT_CLAUDE_BIN, join(dir, "fixture", "claude"));
      const stub = spawnSync(env.DINOBOT_CLAUDE_BIN, ["--version"], { encoding: "utf8" });
      assert.equal(stub.status, 1);
      assert.equal(stub.stdout, "");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("dictation is off in the layer's daemon; only the dictation-restart checks turn it on, with local speech", () => {
    assert.match(readFileSync(join(DIR, "lib", "daemon.mjs"), "utf8"), /PASEO_DICTATION_ENABLED: "0"/);
    const env = dictationEnv("/models");
    assert.deepEqual(env, { PASEO_DICTATION_ENABLED: "1", PASEO_DICTATION_STT_PROVIDER: "local", PASEO_DICTATION_LOCAL_STT_MODEL: "parakeet-tdt-0.6b-v2-int8", PASEO_LOCAL_MODELS_DIR: "/models", PASEO_LOG_CONSOLE_LEVEL: "debug" });
  });
  it("dictation-restart (DR3): a clip that fails across the reconnect, or is not resumed, fails the check", () => {
    const pino = (msg) => `{"level":20,"dictationId":"d1","msg":"${msg}"}`;
    assert.equal(countDictationResumes([pino("Dictation stream resumed"), pino("Dictation resumed after its transcript was sent"), pino("Dictation stream started")].join("\n")), 2);
    assert.equal(countDictationResumes(""), 0);
    assert.deepEqual(judgeDictationOutcome({ shown: "No speech was heard in that recording. It is kept: retry or discard.", outcomeShown: true, resumes: 1 }), []);
    // Silence ends as a failed clip with this reason: expected, not a failure of the check.
    assert.deepEqual(judgeDictationOutcome({ shown: "Dictation failed: No speech was heard in that recording", outcomeShown: true, resumes: 1, appFailures: ["No speech was heard in that recording. It is kept: retry or discard."] }), []);
    // The v0.1.25 dry run: the drain timed out mid-reconnect; the vault's retry later ended at "No speech".
    const device = [
      "E  Paseo[1:2] [com.facebook.react.log:javascript] '[useDictation] Failed to complete dictation', [Error: Timed out waiting for dictation stream delivery]",
      "E  Paseo[1:2] [com.facebook.react.log:javascript] '[MessageInput] Dictation error:', [Error: Timed out waiting for dictation stream delivery]",
    ].join("\n");
    assert.deepEqual(dictationFailuresInDeviceLog(device), ["Timed out waiting for dictation stream delivery"]);
    const noSpeech = "E  Paseo[1:2] [com.facebook.react.log:javascript] '[useDictation] Failed to complete dictation', { [DictationNoSpeechError: No speech was heard in that recording. It is kept: retry or discard.] name: 'DictationNoSpeechError' }";
    assert.deepEqual(judgeDictationOutcome({ shown: "Dictation failed: No speech was heard in that recording", outcomeShown: true, resumes: 1, appFailures: dictationFailuresInDeviceLog(noSpeech) }), []);
    const earlier = "E  Paseo[1:2] [com.facebook.react.log:javascript] '[useDictation] Earlier dictation failed; kept for retry', { [Error: Timed out waiting for dictation stream delivery] }";
    assert.deepEqual(dictationFailuresInDeviceLog(earlier), ["Timed out waiting for dictation stream delivery"]);
    assert.deepEqual(judgeDictationOutcome({ shown: "Dictation failed: No speech was heard in that recording", outcomeShown: true, resumes: 1, appFailures: dictationFailuresInDeviceLog(device) }), ["the app failed 1 dictation finish(es): Timed out waiting for dictation stream delivery"]);
    assert.deepEqual(judgeDictationOutcome({ shown: "Dictation failed: Timed out waiting for dictation stream delivery", outcomeShown: true, resumes: 1 }), ['a stopped clip failed across the reconnect ("Dictation failed: Timed out waiting for dictation stream delivery")']);
    assert.deepEqual(judgeDictationOutcome({ shown: "Reconnecting to host", outcomeShown: false, resumes: 1 }), ["no dictation outcome on screen within 60 s of the link coming back"]);
    assert.match(judgeDictationOutcome({ shown: "No speech was heard", outcomeShown: true, resumes: 0 }).join(), /resumed no dictation stream/);
    for (const prefix of ["dictation", "group-dictation"]) {
      const flow = readFileSync(join(DIR, "flows", `${prefix}-stop-and-restart.yaml`), "utf8");
      assert.match(flow, /Reconnecting to host\|Connection timed out[\s\S]*Insert transcription[\s\S]*dictation-start-again[\s\S]*takeScreenshot: .*-recording-offline/, prefix);
    }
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
  it("the layer's OPTCHAT_HOME is a short /tmp folder, so a bot's profile lock socket fits macOS's 103 bytes", () => {
    const src = readFileSync(join(DIR, "run-layer.mjs"), "utf8");
    const m = src.match(/mkdtempSync\("([^"]+)"\)/);
    assert.ok(m, "run-layer.mjs makes its OPTCHAT_HOME with mkdtempSync");
    assert.match(src, /botsEnv\.OPTCHAT_HOME = join\(optchatRoot, "optchat"\)/);
    assert.match(src, /optchatHome: botsEnv\.OPTCHAT_HOME/, "chat-search's log goes into the same short home");
    // pi-optchat's lock: <OPTCHAT_HOME>/profiles/<bot>/lock.sock (optchat/src/lock.ts); macOS resolves /tmp to /private/tmp.
    const longestBot = [ARCHIVED_BOT.id, "alpha", "bravo", "charlie"].sort((a, b) => b.length - a.length)[0];
    const sock = `/private${m[1]}XXXXXX/optchat/profiles/${longestBot}/lock.sock`;
    assert.ok(Buffer.byteLength(sock) <= 103, `${sock} is ${Buffer.byteLength(sock)} bytes`);
    // The seed writes into the home it is given.
    const dir = join(REPO, ".test-tmp-ios-sim-optchat-home");
    rmSync(dir, { recursive: true, force: true });
    try {
      const bots = seedGroupChat(join(dir, "group")).PASEO_BOTS_ROOT;
      const home = join(dir, "short", "optchat");
      const env = seedChatSearch({ dir: join(dir, "search"), daemonHome: join(dir, "daemon-home"), botsRoot: bots, optchatHome: home });
      assert.equal(env.OPTCHAT_HOME, home);
      assert.ok(existsSync(join(home, "profiles", "alpha", "main")));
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
      // The three newest days (1,200 entries) and 50 older days of 400 (chat-search-drop's history).
      assert.equal(entries.length, 1200 + 50 * 400);
      const at = entries.findIndex((e) => e.text === DEEP_TEXT);
      // A reopened chat replays the newest 400 entries (CcEngine.recent): the words are older.
      assert.ok(at >= 0 && at < entries.length - 400 && entries[at].kind === "talk", String(at));
      assert.ok(new RegExp(QUERY, "i").test(DEEP_TEXT));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("chat-search-drop: a real-sized bot log, the words on an early day, one log under two engines' archived chats", () => {
    const dir = join(REPO, ".test-tmp-ios-sim-search-drop");
    rmSync(dir, { recursive: true, force: true });
    try {
      const bots = seedGroupChat(join(dir, "group")).PASEO_BOTS_ROOT;
      const daemonHome = join(dir, "daemon-home");
      const env = seedChatSearch({ dir: join(dir, "search"), daemonHome, botsRoot: bots });
      const read = (id) => JSON.parse(readFileSync(join(daemonHome, "agents", `${id}.json`), "utf8"));
      const cc = read(CHAT_ID);
      const agy = read(AGY_CHAT_ID);
      assert.deepEqual([cc.provider, agy.provider], ["optchat-cc", "optchat-agy"]);
      assert.ok(cc.archivedAt && agy.archivedAt);
      // Both engines persist the bot as their session and replay its one log.
      assert.equal(agy.persistence.sessionId, cc.persistence.sessionId);
      assert.ok(!new RegExp(DROP_QUERY, "i").test(cc.title));
      const main = join(env.OPTCHAT_HOME, "profiles", "alpha", "main");
      const files = readdirSync(main).sort();
      // A real bot log's size class (14 Dec: 20-52 day files, 1-41 MB per bot).
      const bytes = files.reduce((sum, f) => sum + statSync(join(main, f)).size, 0);
      assert.ok(files.length >= 50 && bytes > 8e6 && bytes < 40e6, `${files.length} files, ${bytes} bytes`);
      const hits = files.filter((f) => readFileSync(join(main, f), "utf8").includes(DROP_TEXT));
      assert.deepEqual(hits, [files[4]]);
      assert.ok(new RegExp(DROP_QUERY, "i").test(DROP_TEXT));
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
    for (const f of ["run.sh", "mac/run-on-mac.sh", "mac/slots.sh", "mac/prune.sh", "mac/nightly.sh", "mac/install-nightly.sh", "mac/uninstall-nightly.sh"]) {
      execFileSync("bash", ["-n", join(DIR, f)]);
    }
  });
  it("each slot runs from one fixed tree path, so paths the app shows match the baselines", () => {
    // 10 Dec: the tree lived at src/<stamp>; the Plugins page shows a plugin's directory, so the
    // home screen differed on every run. 12 Dec: one fixed path per sim slot (sim1, sim2, ...), the
    // length of the old "tree", with the paths' slot-dependent lines masked on the home screen.
    const s = readFileSync(join(DIR, "mac", "run-on-mac.sh"), "utf8");
    const slot = s.indexOf('step "sim slot $SLOT of');
    const sync = s.indexOf('rsync -a --delete --exclude node_modules');
    assert.ok(slot > 0 && sync > slot, "the tree is synced to the slot's path only once the slot is held");
    assert.match(s, /STABLE=\$\(sim_tree "\$ROOT" "\$SLOT"\)/);
    assert.ok(sync < s.indexOf('build/pnpm.sh" install'), "before anything is built or run from it");
    const slots = readFileSync(join(DIR, "mac", "slots.sh"), "utf8");
    assert.match(slots, /sim_tree\(\) \{ echo "\$1\/sim\$2"; \}/);
    assert.equal("sim1".length, "tree".length, "the slot tree's name wraps the plugin paths as the old tree did");
    const masks = JSON.parse(readFileSync(join(DIR, "screens.json"), "utf8")).masks.home;
    assert.equal(masks.length, 2, "the bots and steer-fixture path lines are masked on home");
    for (const m of masks) assert.ok(m.y > 0.6 && m.y + m.h < 0.9 && m.x + m.w < 0.75, "masks stay on the path lines, clear of the toggles");
  });
  it("the run reuses one checkout per slot and removes the tree it was sent", () => {
    // 11 Dec: every failed run kept its own 2.6 GB tree (own node_modules) in src/: 46 in two days.
    const s = readFileSync(join(DIR, "mac", "run-on-mac.sh"), "utf8");
    assert.doesNotMatch(s, /rm -rf "\$STABLE"/, "the slot's checkout (and its node_modules) stays between runs");
    assert.doesNotMatch(s, /mv "\$SRC"/);
    const exit = s.slice(s.indexOf("on_exit() {"), s.indexOf("trap on_exit EXIT"));
    assert.match(exit, /rm -rf "\$IN_SRC"/, "the sent tree goes on every exit");
    assert.match(s, /case "\$IN_SRC" in "\$ROOT"\/src\/\?\*\)/, "only a tree under <root>/src/ is removed");
    const cleanup = s.slice(s.indexOf("cleanup() {"), s.indexOf("CLEANUP=1"));
    assert.ok(cleanup.indexOf("--dd") > cleanup.indexOf("sim_take_build_lock"), "TestFlight DerivedData is pruned only under the build lock");
    assert.ok(cleanup.indexOf("sim_release_slot") > cleanup.lastIndexOf("$PRUNE"), "the slot is released last");
    assert.match(readFileSync(join(DIR, "mac", "nightly.sh"), "utf8"), /rm -rf "\$SRC"/);
  });
  it("the build lock is held only around prebuild and xcodebuild, and not at all for a cached app", () => {
    const s = readFileSync(join(DIR, "mac", "run-on-mac.sh"), "utf8");
    const take = s.indexOf('sim_build_lock_or_cache "$ROOT" "$CKEY" "$FLAVOUR" "$LOCK" $$ "$(left)"');
    const release = s.indexOf('sim_release_build_lock "$LOCK" $$; BUILD_LOCKED=""');
    assert.ok(take > 0 && release > take);
    assert.ok(s.indexOf('build/pnpm.sh" install') < take, "pnpm install and the server build run without the build lock");
    for (const k of ["npx expo prebuild", "xcodebuild -workspace", "sim_store_app"]) {
      const i = s.indexOf(k);
      assert.ok(i > take && i < release, `${k} runs under the build lock`);
    }
    assert.ok(s.indexOf("sim_cached_app") < take, "a cached app is looked up before the lock");
    assert.ok(s.indexOf("simctl boot") > release, "the simulator boots after the lock is released");
    assert.match(s, /--port "\$PORT"/);
    assert.match(s, /--driver-port "\$DRIVER_PORT"/, "the slot's own Maestro driver port reaches the layer");
    assert.match(readFileSync(join(DIR, "lib", "maestro.mjs"), "utf8"), /"--driver-host-port", String\(o\.driverPort\)/, "and maestro hierarchy uses it");
    assert.doesNotMatch(s, /SIM_NAME=dinobot-ios-sim$/m, "never the simulator of runners from before slots");
  });
  it("the app cache is keyed by APPKEY (else the commit); prebuild is skipped only on the same native stamp, own flavour", () => {
    const s = readFileSync(join(DIR, "mac", "run-on-mac.sh"), "utf8");
    assert.match(s, /^CKEY=\$\{APPKEY:\+app-\$APPKEY\}; CKEY=\$\{CKEY:-\$COMMIT\}$/m);
    assert.doesNotMatch(s, /sim_(cached|store)_app "\$ROOT" "\$\{?COMMIT/, "never keyed by the bare commit when an APPKEY exists");
    const skip = s.indexOf('"$(cat ios/.ios-sim-prebuild 2>/dev/null)" = "$PBKEY"');
    assert.ok(skip > 0 && skip < s.indexOf("npx expo prebuild"), "the stamp is compared before prebuild");
    assert.match(s, /\[ "\$FLAVOUR" = own \] && \[ "\$\{IOS_SIM_PREBUILD_CACHE:-1\}" != 0 \]/, "own flavour only, and it can be turned off");
    assert.match(s, /PBKEY="fp \$FPH nat \$NAT xcode/, "fingerprint, the app's native folders and the Xcode version");
    assert.ok(s.indexOf('echo "$PBKEY" > ios/.ios-sim-prebuild') > s.indexOf("npx expo prebuild"), "stamped only after a prebuild that passed");
  });
  it("DerivedData sees one spelling of its path: ROOT is the real path, a two-spelling module cache is cleared once", () => {
    const s = readFileSync(join(DIR, "mac", "run-on-mac.sh"), "utf8");
    const real = s.indexOf('ROOT=$(cd "$ROOT" && pwd -P)');
    assert.ok(real > 0 && real < s.indexOf('DD="$ROOT/derived-data-$SLOT"'), "ROOT is resolved before DerivedData is named");
    const retry = s.indexOf('grep -q "is defined in both"');
    assert.ok(retry > s.indexOf("xcodebuild -workspace") && retry < s.indexOf('fail "xcodebuild'), "one retry, then the failure");
    assert.match(s, /rm -rf "\$DD\/ModuleCache\.noindex"/);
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
      for (const k of ["tree", "sim1", "slots", "derived-data", "baselines", "bin"]) dir(`ios-sim/${k}`, 60);
      // apps: 6 cached commits; the oldest is what last-own points to; a stale half copy.
      for (let i = 1; i <= 6; i++) dir(`ios-sim/apps/c${i}-own`, 10 - i, { "app-name": "Paseo.app" });
      dir("ios-sim/apps/c9-own.tmp.123", 5);
      // xctest-runner: 3 unpacked driver jars and a stale half-unpacked one.
      for (let i = 1; i <= 3; i++) dir(`ios-sim/xctest-runner/j${i}`, 10 - i);
      dir("ios-sim/xctest-runner/j9.tmp-42", 5);
      // dd: 5 build DerivedData folders and one that is not ours.
      for (let i = 1; i <= 5; i++) dir(`dd/dinobot-b${i}`, 10 - i);
      dir("dd/flint-thing", 90);
      execFileSync("ln", ["-s", "c1-own", join(root, "ios-sim/apps/last-own")]);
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
      assert.deepEqual(ls("ios-sim"), ["apps", "baselines", "bin", "derived-data", "results", "sim1", "slots", "src", "tree", "xctest-runner"]);
      assert.deepEqual(ls("ios-sim/xctest-runner"), ["j2", "j3"], "newest 2 runners stay; the stale half unpack goes");
      assert.deepEqual(ls("ios-sim/apps"), ["c1-own", "c3-own", "c4-own", "c5-own", "c6-own", "last-own"], "newest 4 apps and the last one built stay; the stale half copy goes");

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
  it("APPKEY: a change to what goes into the app gives a new key; bots, server, docs and tests do not", () => {
    // run.sh keys the Mac's app cache by this, so a wrong "same key" would test a stale app.
    const fn = readFileSync(join(DIR, "run.sh"), "utf8").match(/^app_key\(\) \{[\s\S]*?^\}$/m)[0];
    const dir = join(REPO, ".test-tmp-ios-sim-appkey");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const sh = (cmd) => execFileSync("bash", ["-c", cmd], { cwd: dir, encoding: "utf8" }).trim();
    const put = (f, text) => { mkdirSync(join(dir, f, ".."), { recursive: true }); writeFileSync(join(dir, f), text); };
    const commit = () => sh("git add -A && git -c user.name=t -c user.email=t@example.com commit -qm c && git rev-parse HEAD");
    const key = (sha) => sh(`REPO=${JSON.stringify(dir)}; ${fn}\napp_key ${sha}`);
    try {
      sh("git init -q");
      for (const f of ["paseo/packages/app/src/a.ts", "paseo/packages/protocol/src/p.ts", "paseo/packages/server/src/s.ts",
        "paseo/packages/cli/c.ts", "paseo/pnpm-lock.yaml", "paseo/docs/d.md", "paseo/README.md", "lib/product.json",
        "test/ios-sim/mac/run-on-mac.sh", "test/ios-sim/run-layer.mjs", "plugins/bots/b.ts", "CHANGELOG.md"]) put(f, "1\n");
      const base = key(commit());
      assert.match(base, /^[0-9a-f]{40}$/);
      for (const f of ["paseo/packages/server/src/s.ts", "paseo/packages/cli/c.ts", "paseo/docs/d.md", "paseo/README.md",
        "test/ios-sim/run-layer.mjs", "plugins/bots/b.ts", "CHANGELOG.md"]) {
        put(f, `changed ${f}\n`);
        assert.equal(key(commit()), base, `${f} does not go into the app`);
      }
      for (const f of ["paseo/packages/app/src/a.ts", "paseo/packages/protocol/src/p.ts", "paseo/pnpm-lock.yaml",
        "lib/product.json", "test/ios-sim/mac/run-on-mac.sh", "paseo/packages/app/src/new.ts", "paseo/patches/x.patch"]) {
        const before = key(sh("git rev-parse HEAD"));
        put(f, `changed ${f}\n`);
        assert.notEqual(key(commit()), before, `${f} goes into the app (or its build)`);
      }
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

describe("r10 screens: island mask and daemon test clock", () => {
  it("every screen masks the Dynamic Island and only the island, clear of the clock and the status icons", () => {
    // 14 Dec: SpringBoard drew the island as a black pill in one r10-drained screenshot (39k px at
    // x 415-790, y 40-152 of 1206x2622) and not in its baseline; the app draws nothing there.
    const [m, ...rest] = JSON.parse(readFileSync(join(DIR, "screens.json"), "utf8")).masks["*"];
    assert.equal(rest.length, 0);
    const [W, H] = [1206, 2622];
    assert.ok(m.x * W <= 415 && (m.x + m.w) * W >= 790 && m.y * H <= 40 && (m.y + m.h) * H >= 152, "the island's pixels are inside");
    assert.ok(m.x * W > 300, "the status bar clock (09:41, left of x 300) is compared");
    assert.ok((m.x + m.w) * W < 860, "the signal, wifi and battery icons (right of x 860) are compared");
    assert.ok((m.y + m.h) * H < 180, "the chat header (from y 190) is compared");
  });

  it("moves the wall clock of a daemon process and its children, and nothing else", async () => {
    const { clockEnv, setClock, todayAt, clockProcesses } = await import("./ios-sim/lib/daemon-clock.mjs");
    const { spawn } = await import("node:child_process");
    const dir = join(REPO, ".test-tmp-ios-sim-clock");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "clock");
    // A parent that forks a child (as the supervisor forks its worker); each answers "t" with its clocks.
    const script = join(dir, "proc.mjs");
    writeFileSync(script, `
      import { fork } from "node:child_process";
      import { createInterface } from "node:readline";
      const report = () => JSON.stringify({ pid: process.pid, now: Date.now(), made: new Date().getTime(), str: Date(), fixed: new Date(0).getTime(), parsed: Date.parse("2020-01-01T00:00:00Z"), inst: new Date() instanceof Date });
      if (process.argv[2] === "child") {
        process.on("message", () => process.send(report()));
        process.send("ready");
      } else {
        const kid = fork(process.argv[1], ["child"]);
        const answers = [];
        kid.on("message", (m) => { if (m === "ready") console.log("ready"); else answers.push(m); });
        createInterface({ input: process.stdin }).on("line", () => {
          kid.send("t");
          kid.once("message", (m) => console.log(JSON.stringify([JSON.parse(report()), JSON.parse(m)])));
        });
        process.stdin.on("end", () => kid.kill());
      }
    `);
    const p = spawn(process.execPath, [script], { env: { ...process.env, ...clockEnv(file) }, stdio: ["pipe", "pipe", "inherit"] });
    const lines = [];
    let wake = () => {};
    let buf = "";
    p.stdout.on("data", (d) => {
      buf += d;
      for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) { lines.push(buf.slice(0, i)); wake(); }
    });
    const nextLine = () => new Promise((r) => { if (lines.length) r(lines.shift()); else wake = () => { wake = () => {}; r(lines.shift()); }; });
    try {
      assert.equal(await nextLine(), "ready");
      assert.equal(clockProcesses(file).length, 2, "the parent and its child both loaded the clock");
      const target = todayAt(23, 28);
      const before = Date.now();
      const r = await setClock(file, target);
      assert.equal(r.pids.length, 2);
      p.stdin.write("t\n");
      const answers = JSON.parse(await nextLine());
      const spent = Date.now() - before;
      for (const a of answers) {
        assert.ok(a.now >= target && a.now <= target + spent + 50, `Date.now() reads the set time (${a.now - target} ms after it)`);
        assert.ok(a.made >= target && a.made <= target + spent + 50, "new Date() too");
        assert.match(a.str, /23:28:/, "Date() as a function too");
        assert.equal(a.fixed, 0, "a Date built from a value is untouched");
        assert.equal(a.parsed, Date.UTC(2020, 0, 1));
        assert.equal(a.inst, true, "instanceof Date still holds");
      }
    } finally {
      p.stdin.end();
      await new Promise((r) => p.on("close", r));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to report a clock no daemon process applied", async () => {
    const { setClock } = await import("./ios-sim/lib/daemon-clock.mjs");
    const dir = join(REPO, ".test-tmp-ios-sim-clock-none");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    try {
      await assert.rejects(setClock(join(dir, "clock"), Date.now(), { timeoutMs: 300 }), /did not apply generation 1/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the r10 check sets the baseline's message times and waits for one header before each screen", () => {
    const s = readFileSync(join(DIR, "checks.mjs"), "utf8");
    const body = s.slice(s.indexOf("export const phoneStore"), s.indexOf("export const mermaid"));
    assert.ok(body.indexOf("clock.set(todayAt(23, 28))") < body.indexOf("driver.compose(ref, prompt)"), "the first prompt is stamped 23:28");
    assert.ok(body.indexOf("clock.set(todayAt(23, 30))") < body.indexOf("link.up()"), "the drained draft is stamped 23:30");
    for (const n of ["r10-cold-offline", "r10-draft-restored"]) assert.match(body, new RegExp(`r10Snap\\("${n}", \\{ offline: true \\}\\)`), `${n} waits for the connection banner`);
    assert.match(body, /r10Snap\("r10-drained"\)/);
    assert.match(body, /"wait-id", \{ ID: "connection-banner"/);
    assert.doesNotMatch(body, /[^0-9A-Za-z]snap\("r10-/, "no r10 screen skips the header wait");
    assert.match(body, /const headerId = pluginHome \? "back-to-home" : "menu-button"/);
    assert.match(body, /"wait-id", \{ ID: headerId/);
    assert.match(readFileSync(join(DIR, "run-layer.mjs"), "utf8"), /pluginHome: withBots,/);
  });
});

describe("daemon restart waits for the app", () => {
  const hello = (clientId, pid = 1) => JSON.stringify({ level: 30, pid, clientId, peer: "loopback", msg: "Client connected via hello" });
  it("counts only the app's hellos: not the daemon's plugins, not the layer's observer", async () => {
    const { appHellos } = await import("./ios-sim/lib/daemon.mjs");
    const text = [hello("plugin:bots"), hello("ios-sim-observer-42"), "not json", JSON.stringify({ msg: "Client connected; awaiting hello" }), hello("cid_app")].join("\n");
    assert.deepEqual(appHellos(text), ["cid_app"]);
    assert.deepEqual(appHellos([hello("plugin:ios-sim-steer-fixture"), hello("ios-sim-observer-1")].join("\n")), []);
  });

  it("resolves on the app's hello after the restart, not on one from before it", async () => {
    const { waitForAppSession } = await import("./ios-sim/lib/daemon.mjs");
    const dir = join(REPO, ".test-tmp-ios-sim-restart");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const { appendFileSync, statSync } = await import("node:fs");
    const log = join(dir, "daemon.log");
    try {
      writeFileSync(log, `${hello("cid_app", 1)}\n`); // the old daemon's session
      const from = statSync(log).size;
      const wait = waitForAppSession(log, from, { timeoutMs: 20_000 });
      // The new daemon: its plugins and the observer, then the app.
      appendFileSync(log, `${hello("plugin:bots", 2)}\n${hello("ios-sim-observer-9", 2)}\n${hello("cid_app2", 2)}\n`);
      assert.equal(await wait, "cid_app2", "the old daemon's hello (before the offset) does not count");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails when the app does not come back", async () => {
    const { waitForAppSession } = await import("./ios-sim/lib/daemon.mjs");
    const dir = join(REPO, ".test-tmp-ios-sim-restart-none");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    try {
      const log = join(dir, "daemon.log");
      writeFileSync(log, `${hello("cid_app")}\n${hello("ios-sim-observer-1")}\n`);
      await assert.rejects(waitForAppSession(log, 0 + Buffer.byteLength(`${hello("cid_app")}\n`), { timeoutMs: 300 }), /the app did not reconnect/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("restartDaemon waits for the app after the observer, and the layer daemon has the clock from the start", () => {
    const s = readFileSync(join(DIR, "run-layer.mjs"), "utf8");
    const body = s.slice(s.indexOf("async function restartDaemon"), s.indexOf("const ctxBase"));
    assert.ok(body.indexOf("statSync(daemonOpts.log)") < body.indexOf("daemon = await startDaemon("), "the log offset is taken before the new daemon starts");
    assert.ok(body.indexOf("observer.isConnected") < body.indexOf("waitForAppSession(daemonOpts.log, logFrom)"));
    assert.match(s, /env: \{ \.\.\.botsEnv, \.\.\.clockEnv\(clockFile\) \}/);
    assert.doesNotMatch(body.slice(body.indexOf("useDaemonClock")), /restartDaemon\(/, "setting the clock never restarts the daemon");
  });
});
