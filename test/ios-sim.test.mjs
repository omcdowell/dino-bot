// The iOS simulator layer's parts that run anywhere, without a Mac: PNG coding, the screenshot
// comparison, the text-box check, the link proxy, deep links, the hierarchy reader, the flows, the
// steer fixture's manifest and the shell scripts' syntax. The layer itself runs on the Mac
// (test/ios-sim/run.sh; see test/ios-sim/README.md).
//   node --test test/ios-sim.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, existsSync } from "node:fs";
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
import { CHECKS } from "./ios-sim/checks.mjs";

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
  it("the release checks are the three the release needs", () => {
    assert.deepEqual(CHECKS.map((c) => c.id), ["steer-order", "phone-store", "mermaid"]);
  });
});

describe("flows, fixture and scripts", () => {
  it("every flow the layer runs exists and its test ids are in the app", () => {
    const flows = readdirSync(join(DIR, "flows")).filter((f) => f.endsWith(".yaml"));
    const code = ["lib/simulator-driver.mjs", "checks.mjs", "run-layer.mjs"].map((f) => readFileSync(join(DIR, f), "utf8")).join("\n");
    for (const name of new Set([...code.matchAll(/flow\("([\w-]+)"/g)].map((m) => m[1]))) assert.ok(flows.includes(`${name}.yaml`), name);
    const app = join(REPO, "paseo", "packages", "app", "src");
    if (!existsSync(app)) return;
    const ids = new Set(flows.flatMap((f) => [...readFileSync(join(DIR, "flows", f), "utf8").matchAll(/\bid: "([\w-]+)"/g)].map((m) => m[1])));
    const src = execFileSync("grep", ["-rhoE", "testID(=|: )\"[a-z0-9-]+\"", app], { encoding: "utf8" });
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
    for (const f of ["run.sh", "mac/run-on-mac.sh", "mac/nightly.sh", "mac/install-nightly.sh", "mac/uninstall-nightly.sh"]) {
      execFileSync("bash", ["-n", join(DIR, f)]);
    }
  });
  it("the nightly agent is removable by the documented steps", () => {
    const un = readFileSync(join(DIR, "mac", "uninstall-nightly.sh"), "utf8");
    assert.match(un, /launchctl bootout/);
    assert.match(un, /local\.dinobot\.ios-sim-nightly\.plist/);
    assert.match(readFileSync(join(DIR, "README.md"), "utf8"), /uninstall-nightly\.sh/);
  });
});
