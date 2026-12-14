// The iOS simulator layer's direct XCTest driver (test/ios-sim/lib/xcuitest-client.mjs), without a
// Mac: the flow files parse into the commands it runs, the screen reads as `maestro hierarchy` does
// (attributes, bounds, off-screen elements), selectors find what Maestro's find, and whole flows run
// against a stand-in XCTest runner (an HTTP server with the runner's endpoints).
//   node --test test/ios-sim-xcuitest.test.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { parseFlow, parseYamlDocuments } from "./ios-sim/lib/flow-yaml.mjs";
import { axToTree, filterOutOfBounds, findDeepest, maestroRegex, refreshElement, screenTree, selectorOf } from "./ios-sim/lib/hierarchy.mjs";
import { createXcuitest, differencePercent, parsePoint } from "./ios-sim/lib/xcuitest-client.mjs";
import { encodePng } from "./ios-sim/lib/png.mjs";

const DIR = join(import.meta.dirname, "ios-sim");
const TMP = join(import.meta.dirname, "..", ".test-tmp-ios-sim-xcuitest");
before(() => { rmSync(TMP, { recursive: true, force: true }); mkdirSync(TMP, { recursive: true }); });
after(() => rmSync(TMP, { recursive: true, force: true }));

const SUPPORTED = new Set(["tapOn", "inputText", "eraseText", "hideKeyboard", "swipe", "waitForAnimationToEnd", "extendedWaitUntil", "runFlow", "openLink", "launchApp", "takeScreenshot"]);

describe("flow files", () => {
  it("every flow parses into commands the driver runs", () => {
    const anyEnv = new Proxy({}, { has: () => true, get: (_, k) => `v-${String(k)}`, getOwnPropertyDescriptor: (_, k) => ({ value: `v-${String(k)}`, enumerable: true, configurable: true }) });
    const names = readdirSync(join(DIR, "flows")).filter((f) => f.endsWith(".yaml"));
    assert.ok(names.length >= 20);
    const walk = (cmds) => {
      for (const c of cmds) {
        const name = typeof c === "string" ? c : Object.keys(c)[0];
        assert.ok(SUPPORTED.has(name), `unsupported command ${name}`);
        if (name === "runFlow") walk(c.runFlow.commands);
      }
    };
    for (const f of names) {
      const { config, commands } = parseFlow(readFileSync(join(DIR, "flows", f), "utf8"), anyEnv);
      assert.equal(config.appId, "v-APP_ID", f);
      walk(commands);
    }
  });

  it("reads the YAML forms the flows use", () => {
    const [cfg, cmds] = parseYamlDocuments(`# comment
appId: \${APP_ID}
---
- tapOn:
    text: "Send message|Queue message"   # trailing comment
    waitToSettleTimeoutMs: 500
- tapOn: "Allow"
- hideKeyboard
- runFlow:
    when:
      visible: 'It''s'
    commands:
      - tapOn: "Allow"
      - eraseText
`);
    assert.deepEqual(cfg, { appId: "${APP_ID}" });
    assert.deepEqual(cmds, [
      { tapOn: { text: "Send message|Queue message", waitToSettleTimeoutMs: "500" } },
      { tapOn: "Allow" },
      "hideKeyboard",
      { runFlow: { when: { visible: "It's" }, commands: [{ tapOn: "Allow" }, "eraseText"] } },
    ]);
  });

  it("fills ${NAME} from the flow's variables and refuses one it was not given", () => {
    const text = "appId: ${APP_ID}\n---\n- inputText: ${TEXT}\n";
    assert.deepEqual(parseFlow(text, { APP_ID: "a", TEXT: "hi: there #1" }).commands, [{ inputText: "hi: there #1" }]);
    assert.throws(() => parseFlow(text, { APP_ID: "a" }), /TEXT is not set/);
    assert.throws(() => parseYamlDocuments("- tapOn: [a, b]\n"), /unsupported YAML/);
  });
});

// An AXElement as the runner sends it.
function ax(o = {}, children = []) {
  return {
    label: "", elementType: 0, identifier: "", horizontalSizeClass: 0, windowContextID: 0, verticalSizeClass: 0,
    selected: false, displayID: 0, hasFocus: false, placeholderValue: null, value: null, title: null, enabled: true,
    frame: { X: 0, Y: 0, Width: 400, Height: 800 }, ...o, children,
  };
}

describe("screen tree", () => {
  it("maps elements to maestro hierarchy's attributes, in its order", () => {
    const t = axToTree(ax({ label: "Send", identifier: "send", title: "", value: "v", placeholderValue: "Message", frame: { X: 10.7, Y: 20.2, Width: 30.6, Height: 40.5 }, elementType: 40, hasFocus: true }));
    assert.deepEqual(Object.keys(t.attributes), ["accessibilityText", "title", "value", "text", "hintText", "resource-id", "bounds", "enabled", "focused", "selected", "checked"]);
    assert.equal(t.attributes.text, "v"); // empty title -> value
    assert.equal(t.attributes.bounds, "[10,20][41,60]");
    assert.equal(t.attributes.focused, "true");
    assert.equal(t.attributes.checked, "false");
    assert.equal(axToTree(ax({ elementType: 40, value: "1" })).attributes.checked, "true");
    assert.equal(axToTree(ax({ title: null, value: "v" })).attributes.text, ""); // no title -> ""
    assert.deepEqual(Object.keys(t).slice(0, 2), ["attributes", "children"]);
  });

  it("drops what is off screen, keeping parents of what is on it", () => {
    const raw = axToTree(ax({}, [
      ax({ identifier: "on", frame: { X: 10, Y: 10, Width: 100, Height: 50 } }),
      ax({ identifier: "below", frame: { X: 10, Y: 900, Width: 100, Height: 50 } }),
      ax({ identifier: "sliver", frame: { X: 10, Y: 795, Width: 100, Height: 100 } }), // 5 % visible
      ax({ identifier: "empty", frame: { X: 10, Y: 10, Width: 0, Height: 0 } }),
      ax({ identifier: "offparent", frame: { X: 0, Y: 2000, Width: 10, Height: 10 } }, [ax({ identifier: "kid", frame: { X: 5, Y: 5, Width: 10, Height: 10 } })]),
    ]));
    const ids = (n) => [n.attributes["resource-id"], ...n.children.flatMap(ids)].filter(Boolean);
    assert.deepEqual(ids(filterOutOfBounds(raw, 400, 800)), ["on", "offparent", "kid"]);
    const allOff = axToTree(ax({ frame: { X: 0, Y: 5000, Width: 1, Height: 1 } }));
    assert.equal(screenTree(allOff, { widthPoints: 400, heightPoints: 800 }), allOff);
  });

  it("matches text as Maestro: whole string, any case, newlines as spaces, label or hint too", () => {
    const rx = maestroRegex("Message agent.*");
    assert.ok(rx.matches("message agent Codex"));
    assert.ok(!rx.matches("Send message agent"));
    assert.ok(maestroRegex("^Open$").matches("Open"));
    assert.ok(!maestroRegex("^Open$").matches("Open in"));
    assert.ok(maestroRegex("Send message|Queue message").matches("Queue message"));
    assert.ok(maestroRegex("a(b").matches("a(b")); // invalid regex -> literal
    const sel = selectorOf("Hello world");
    assert.ok(sel.matches(axToTree(ax({ label: "Hello\nworld" }))));
    assert.ok(sel.matches(axToTree(ax({ placeholderValue: "hello world" }))));
    assert.ok(!sel.matches(axToTree(ax({ identifier: "Hello world" }))));
    const id = selectorOf({ id: "send" });
    assert.ok(id.matches(axToTree(ax({ identifier: "com.x/send" }))));
    assert.equal(id.short, "id: send");
  });

  it("finds the deepest match, and refreshes an element only when it is unique", () => {
    const tree = axToTree(ax({ label: "Send" }, [
      ax({ label: "x" }, [ax({ label: "Send", identifier: "inner", frame: { X: 1, Y: 2, Width: 3, Height: 4 } })]),
      ax({ label: "Send", identifier: "second" }),
    ]));
    assert.equal(findDeepest(tree, selectorOf("Send").matches).attributes["resource-id"], "inner");
    assert.equal(findDeepest(tree, selectorOf("nothing").matches), null);
    const moved = axToTree(ax({}, [ax({ label: "Send", identifier: "inner", frame: { X: 50, Y: 60, Width: 3, Height: 4 } })]));
    assert.equal(refreshElement(moved, findDeepest(tree, selectorOf("Send").matches)).attributes.bounds, "[50,60][53,64]");
    const twice = axToTree(ax({}, [ax({ label: "A" }), ax({ label: "A" })]));
    assert.equal(refreshElement(twice, axToTree(ax({ label: "A" }))), null);
  });

  it("parses points and compares screenshots as Maestro", () => {
    assert.deepEqual(parsePoint("50%,25%"), [50, 25]);
    assert.deepEqual(parsePoint("120, 300"), [120, 300]);
    assert.throws(() => parsePoint("50.5%,20%"), /whole-number/);
    const img = (v) => ({ width: 2, height: 1, data: new Uint8Array([v, v, v, 255, 0, 0, 0, 255]) });
    assert.equal(differencePercent(img(0), img(0)), 0);
    assert.equal(differencePercent(img(0), img(255)), 50);
  });
});

/** A stand-in XCTest runner: the screen is `screen()` (an AXElement tree); taps, text and swipes
 * are recorded and may change it. */
function fakeRunner({ screen, onTouch = () => {}, keyboard = () => false }) {
  const calls = [];
  const png = encodePng({ width: 2, height: 2, data: new Uint8Array(16).fill(200) });
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const path = req.url.split("?")[0].slice(1);
      const json = body ? JSON.parse(body) : null;
      calls.push({ path, body: json });
      const send = (o) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(o)); };
      switch (path) {
        case "status": return send({ status: "ok" });
        case "deviceInfo": return send({ widthPixels: 1200, heightPixels: 2400, widthPoints: 400, heightPoints: 800 });
        case "viewHierarchy": return send({ axElement: screen(), depth: 3 });
        case "isScreenStatic": return send({ isScreenStatic: true });
        case "touch": onTouch(json); return send({});
        case "inputText": case "eraseText": case "swipeV2": case "setPermissions": case "terminateApp": return send({});
        case "keyboard": return send({ isKeyboardVisible: keyboard() });
        case "screenshot": res.setHeader("Content-Type", "image/png"); return res.end(png);
        default: res.statusCode = 404; return res.end("{}");
      }
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, calls })));
}

describe("flows against a stand-in runner", () => {
  it("taps an element's centre and reports Maestro's step lines", async () => {
    let page = "home";
    const r = await fakeRunner({
      screen: () => ax({}, page === "home"
        ? [ax({ identifier: "dictation-start-again", label: "Mic", frame: { X: 100, Y: 200, Width: 51, Height: 40 } })]
        : [ax({ label: "Recording", frame: { X: 0, Y: 0, Width: 100, Height: 40 } })]),
      onTouch: () => { page = "rec"; },
    });
    const flows = join(TMP, "flows1");
    mkdirSync(flows, { recursive: true });
    (await import("node:fs")).writeFileSync(join(flows, "t.yaml"), `appId: \${APP_ID}
---
- tapOn:
    id: "dictation-start-again"
    waitToSettleTimeoutMs: 500
- extendedWaitUntil:
    visible: "Recording"
    timeout: 2000
- takeScreenshot: after-tap
- inputText: \${TEXT}
`);
    const work = join(TMP, "work1");
    const x = createXcuitest({ udid: "U", appId: "app.id", flowsDir: flows, workDir: work, driverPort: r.port });
    const res = await x.flow("t", { TEXT: "hello" });
    r.server.close();
    assert.equal(res.ok, true, res.out);
    assert.match(res.out, /Tap on id: dictation-start-again\.\.\. COMPLETED/);
    const touch = r.calls.find((c) => c.path === "touch");
    assert.deepEqual(touch.body, { x: 125, y: 220, duration: null });
    assert.deepEqual(r.calls.find((c) => c.path === "inputText").body, { text: "hello", appIds: [] });
    assert.ok(existsSync(join(work, "flow-001-t", "after-tap.png")));
    assert.ok(existsSync(join(work, "flow-001-t.log")));
  });

  it("fails a flow whose element never shows, after its timeout, with the screen saved", async () => {
    const r = await fakeRunner({ screen: () => ax({}, [ax({ label: "Other", frame: { X: 0, Y: 0, Width: 10, Height: 10 } })]) });
    const flows = join(TMP, "flows2");
    mkdirSync(flows, { recursive: true });
    (await import("node:fs")).writeFileSync(join(flows, "w.yaml"), `appId: \${APP_ID}
---
- extendedWaitUntil:
    visible:
      text: "Never"
    timeout: 300
- tapOn: "Other"
`);
    const work = join(TMP, "work2");
    const x = createXcuitest({ udid: "U", appId: "app.id", flowsDir: flows, workDir: work, driverPort: r.port });
    const t0 = Date.now();
    const res = await x.flow("w", {});
    const ms = Date.now() - t0;
    r.server.close();
    assert.equal(res.ok, false);
    assert.match(res.out, /Assertion is false: "Never" is visible/);
    assert.ok(ms >= 300 && ms < 5000, `took ${ms} ms`);
    assert.equal(r.calls.filter((c) => c.path === "touch").length, 0); // stopped at the failure
    assert.ok(existsSync(join(work, "flow-001-w", "hierarchy-at-failure.json")));
  });

  it("skips a runFlow whose condition is false and an optional tap that finds nothing", async () => {
    const r = await fakeRunner({ screen: () => ax({}, [ax({ label: "Here", frame: { X: 0, Y: 0, Width: 10, Height: 10 } })]) });
    const flows = join(TMP, "flows3");
    mkdirSync(flows, { recursive: true });
    (await import("node:fs")).writeFileSync(join(flows, "s.yaml"), `appId: \${APP_ID}
---
- runFlow:
    when:
      notVisible: "Here"
    commands:
      - tapOn: "Here"
- runFlow:
    when:
      visible: "Here"
    commands:
      - tapOn: "Here"
- tapOn:
    text: "Missing"
    optional: true
`);
    const x = createXcuitest({ udid: "U", appId: "app.id", flowsDir: flows, workDir: join(TMP, "work3"), driverPort: r.port });
    const res = await x.flow("s", {});
    r.server.close();
    assert.equal(res.ok, true, res.out);
    assert.match(res.out, /Run flow when "Here" is not visible\.\.\. SKIPPED/);
    assert.match(res.out, /Tap on \(Optional\) "Missing"\.\.\. WARNED/);
    assert.equal(r.calls.filter((c) => c.path === "touch").length, 1);
  });

  it("returns the hierarchy as maestro hierarchy prints it", async () => {
    const r = await fakeRunner({ screen: () => ax({}, [ax({ label: "A", frame: { X: 0, Y: 0, Width: 10, Height: 10 } }), ax({ label: "Gone", frame: { X: 0, Y: 5000, Width: 10, Height: 10 } })]) });
    const x = createXcuitest({ udid: "U", appId: "app.id", flowsDir: TMP, workDir: join(TMP, "work4"), driverPort: r.port });
    const h = await x.hierarchy();
    await x.idle();
    r.server.close();
    assert.deepEqual(h.children.map((c) => c.attributes.accessibilityText), ["A"]);
  });
});
