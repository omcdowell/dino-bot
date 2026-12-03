// `dinobot doctor`'s "Claude Code runtime" line (lib/doctor.mjs claudeRuntimeCheck). Pure: the directory listing is faked.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { claudeRuntimeCheck } from "../lib/doctor.mjs";

describe("doctor: Claude Code runtime", () => {
  const dirs = (map) => ({ list: (d) => { if (!(d in map)) throw new Error("ENOENT"); return map[d]; }, has: (f) => !f.includes("broken") });
  it("no line without Claude Code; SDK by default, fetched on first start or listed; TUI when chosen", () => {
    assert.equal(claudeRuntimeCheck({ root: "/r", installed: false }), null);
    const none = claudeRuntimeCheck({ root: "/r", installed: true, ...dirs({}) });
    assert.equal(none.status, "ok");
    assert.match(none.detail, /fetched from npm .* when the first Claude Code bot starts/);
    const got = claudeRuntimeCheck({ root: "/r", runtime: "sdk", installed: true, ...dirs({ "/r/claude-agent-sdk": ["0.3.334", "broken"] }) });
    assert.equal(got.detail, "Claude Agent SDK 0.3.334 (from npm; DINOBOT_CC_RUNTIME=tui for the TUI)");
    const tui = claudeRuntimeCheck({ root: "/r", runtime: " TUI ", installed: true, ...dirs({}) });
    assert.match(tui.detail, /^TUI in herdr/);
  });
});
