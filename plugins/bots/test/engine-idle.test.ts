// Engine idle-stop (server/engine/idle.ts): the setting (DINOBOT_ENGINE_IDLE_MINUTES, `never` the rollback) and the
// clock that parks an engine once it has been idle long enough. Each engine's own park is tested with it
// (cc-sdk-runtime.test.ts, acp-engine.test.ts, engine-contract.test.ts).
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { EngineEvent } from "../server/engine/contract";
import { DEFAULT_IDLE_MINUTES, engineIdleMs, IdleStop } from "../server/engine/idle";

describe("idle-stop setting", () => {
  it("15 minutes by default; minutes as given; never/off/0 is the rollback; nonsense is the default", () => {
    assert.equal(engineIdleMs({}), DEFAULT_IDLE_MINUTES * 60_000);
    assert.equal(engineIdleMs({ DINOBOT_ENGINE_IDLE_MINUTES: "5" }), 300_000);
    assert.equal(engineIdleMs({ DINOBOT_ENGINE_IDLE_MINUTES: "0.5" }), 30_000);
    for (const v of ["never", "NEVER", "off", "0", "no", "false"]) assert.equal(engineIdleMs({ DINOBOT_ENGINE_IDLE_MINUTES: v }), null, v);
    assert.equal(engineIdleMs({ DINOBOT_ENGINE_IDLE_MINUTES: "soon" }), DEFAULT_IDLE_MINUTES * 60_000);
  });
});

/** An engine session as far as idle-stop sees it: events out, and a park that says busy or stopped. */
function fakeEngine() {
  const listeners = new Set<(e: EngineEvent) => void>();
  const s = {
    busy: false,
    parks: 0,
    stopped: false,
    on(l: (e: EngineEvent) => void) {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    async park() {
      s.parks++;
      if (s.busy) return false;
      s.stopped = true;
      return true;
    },
    emit(e: EngineEvent) {
      for (const l of listeners) l(e);
    },
  };
  return s;
}

describe("idle-stop clock", () => {
  it("parks an engine idle for the set time, once; activity starts its clock again", async () => {
    let now = 0;
    const notes: string[] = [];
    const idle = new IdleStop({ idleMs: 60_000, now: () => now, everyMs: 0, note: (t) => notes.push(t) });
    const e = fakeEngine();
    idle.follow("ada", e);
    now = 59_000;
    assert.deepEqual(await idle.sweep(), []);
    e.emit({ type: "turn.start", turn: "t1", message: "m1" });
    now = 100_000;
    assert.deepEqual(await idle.sweep(), [], "an event 41 s ago: not idle long enough");
    now = 120_000;
    assert.deepEqual(await idle.sweep(), ["ada"]);
    assert.equal(e.stopped, true);
    assert.equal(idle.parked("ada"), true);
    assert.match(notes.join("\n"), /engine ada: idle .*stopped/);
    now = 999_000;
    assert.deepEqual(await idle.sweep(), [], "parked: not asked again");
    assert.equal(e.parks, 1);
    e.emit({ type: "turn.start", turn: "t2", message: "m2" });
    assert.equal(idle.parked("ada"), false, "a message woke it: followed again");
    idle.close();
  });

  it("a busy engine says no and is asked again within a minute, never stopped mid-work", async () => {
    let now = 0;
    const idle = new IdleStop({ idleMs: 10 * 60_000, now: () => now, everyMs: 0 });
    const e = fakeEngine();
    e.busy = true;
    idle.follow("bob", e);
    now = 10 * 60_000;
    assert.deepEqual(await idle.sweep(), []);
    assert.equal(e.parks, 1);
    now += 30_000;
    await idle.sweep();
    assert.equal(e.parks, 1, "not asked again at once");
    now += 30_000;
    e.busy = false;
    assert.deepEqual(await idle.sweep(), ["bob"]);
    idle.close();
  });

  it("activity while a park is under way: not counted as parked", async () => {
    let now = 0;
    const idle = new IdleStop({ idleMs: 1000, now: () => now, everyMs: 0 });
    const e = fakeEngine();
    let release!: () => void;
    e.park = () => new Promise<boolean>((r) => (release = () => r(true)));
    idle.follow("cy", e);
    now = 5000;
    const sweeping = idle.sweep();
    e.emit({ type: "turn.start", turn: "t", message: "m" });
    release();
    assert.deepEqual(await sweeping, []);
    assert.equal(idle.parked("cy"), false);
    idle.close();
  });

  it("rollback (never): nothing is followed and nothing stops", async () => {
    const idle = new IdleStop({ idleMs: engineIdleMs({ DINOBOT_ENGINE_IDLE_MINUTES: "never" }), now: () => 1e12, everyMs: 0 });
    const e = fakeEngine();
    idle.follow("ada", e);
    assert.equal(idle.enabled, false);
    assert.deepEqual(await idle.sweep(), []);
    assert.equal(e.parks, 0);
  });
});
