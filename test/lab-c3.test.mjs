// Contract C3 (payload and size budgets) and the shape of the network lab, without Docker: the rules
// in test/lab/c3.mjs, budgets.json, the netem profiles and the journey modules. The lab itself
// (Docker, ~35 s) runs in the merge gate as the "journeys" suite; see test/lab/README.md.
//   node --test test/lab-c3.test.mjs
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import { judge, checkBench, checkSizes, failed } from "./lab/c3.mjs";
import { DRIVER_METHODS, assertDriver, gapsAndRepeats, numberedReply } from "./lab/driver/interface.mjs";

const LAB = join(import.meta.dirname, "lab");
const budgets = JSON.parse(readFileSync(join(LAB, "budgets.json"), "utf8"));
const profiles = JSON.parse(readFileSync(join(LAB, "profiles.json"), "utf8"));

describe("C3 judge", () => {
  it("passes within the target, reports over-target, fails over the ceiling", () => {
    const b = { ceiling: 100, target: 50 };
    assert.equal(judge("k", 40, b).status, "pass");
    assert.equal(judge("k", 50, b).status, "pass");
    assert.equal(judge("k", 80, b).status, "over-target");
    assert.equal(judge("k", 100, b).status, "over-target");
    assert.equal(judge("k", 101, b).status, "fail");
    assert.equal(judge("k", 80, { ceiling: 100 }).status, "pass");
  });
  it("a missing or broken measurement fails, never passes silently", () => {
    for (const v of [undefined, null, Number.NaN, "12"]) assert.equal(judge("k", v, { ceiling: 1 }).status, "missing");
    assert.deepEqual(
      failed([judge("a", 1, { ceiling: 2 }), judge("b", 3, { ceiling: 2 }), judge("c", undefined, { ceiling: 2 })]).map((c) => c.key),
      ["b", "c"],
    );
  });
});

describe("C3 checks", () => {
  const profile = (o = {}) => ({
    connect: { ms: { median: 100 }, rxBytes: { median: 3000 }, txBytes: { median: 1500 } },
    stream: { firstTokenMs: { median: 50 }, rxBytes: { median: 12000 } },
    ...o,
  });
  it("judges wire bytes on their profile and latency on every measured profile", () => {
    const checks = checkBench({ profiles: { lan: profile(), bad3g: profile() } }, budgets);
    const keys = checks.map((c) => c.key);
    for (const k of ["wire.connectRxBytes", "wire.connectTxBytes", "wire.streamRxBytes", "latency.connectMedianMs.lan", "latency.firstTokenMedianMs.bad3g"])
      assert.ok(keys.includes(k), k);
    assert.ok(!keys.includes("latency.connectMedianMs.mobile"), "an unmeasured profile is not judged");
    assert.deepEqual(failed(checks), []);
  });
  it("a bench over a ceiling fails", () => {
    const fat = profile({ stream: { firstTokenMs: { median: 50 }, rxBytes: { median: budgets.wire.streamRxBytes.ceiling + 1 } } });
    assert.deepEqual(failed(checkBench({ profiles: { lan: fat } }, budgets)).map((c) => c.key), ["wire.streamRxBytes"]);
  });
  it("judges only the sizes that were measured", () => {
    const checks = checkSizes({ iosBundleBytes: 1, linuxTarballBytes: budgets.size.linuxTarballBytes.ceiling + 1 }, budgets);
    assert.deepEqual(checks.map((c) => [c.key, c.status]), [["size.iosBundleBytes", "pass"], ["size.linuxTarballBytes", "fail"]]);
  });
});

describe("budgets.json and profiles.json", () => {
  const limits = [
    ...Object.values(budgets.wire),
    ...Object.values(budgets.latency).flatMap((p) => Object.values(p)),
    ...Object.values(budgets.size),
  ];
  it("every budget has a positive ceiling, and a target (if any) at or under it", () => {
    for (const b of limits) {
      assert.ok(Number.isFinite(b.ceiling) && b.ceiling > 0, JSON.stringify(b));
      if (b.target != null) assert.ok(b.target <= b.ceiling, JSON.stringify(b));
    }
  });
  it("budgets name only profiles the lab has", () => {
    const named = [
      ...Object.values(budgets.wire).map((b) => b.profile),
      ...Object.values(budgets.latency).flatMap((p) => Object.keys(p)),
    ];
    for (const p of named) assert.ok(profiles[p], p);
    for (const p of ["lan", "mobile", "bad3g"]) assert.match(profiles[p]?.netem ?? "", /delay/, p);
  });
});

describe("journeys", async () => {
  const files = readdirSync(join(LAB, "journeys")).filter((f) => f.endsWith(".mjs")).sort();
  const journeys = await Promise.all(files.map(async (f) => (await import(pathToFileURL(join(LAB, "journeys", f)).href)).default));
  it("J2-J4 run at merge; J1 and J5 are release shells", () => {
    const by = Object.fromEntries(journeys.map((j) => [j.id, j]));
    for (const id of ["J2", "J3", "J4"]) assert.ok(by[id]?.gate === "merge" && !by[id].skip && typeof by[id].run === "function", id);
    for (const id of ["J1", "J5"]) assert.ok(by[id]?.gate === "release" && by[id].skip, id);
  });
  it("every journey names lab profiles", () => {
    for (const j of journeys) for (const p of j.profiles) assert.ok(profiles[p], `${j.id} ${p}`);
  });
  it("the driver interface rejects a driver missing a method", () => {
    const full = Object.fromEntries(DRIVER_METHODS.map((m) => [m, () => {}]));
    assert.equal(assertDriver(full), full);
    const { chatStatus: _gone, ...partial } = full;
    assert.throws(() => assertDriver(partial), /chatStatus/);
  });
  it("gapsAndRepeats counts missing and repeated words", () => {
    assert.deepEqual(gapsAndRepeats(numberedReply(5), 5), { missing: 0, repeated: 0 });
    assert.deepEqual(gapsAndRepeats("w0 w1 w1 w3", 5), { missing: 2, repeated: 1 });
  });
});
