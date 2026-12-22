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
import { labNetworkArgs, shaping } from "./lab/lab.mjs";
import { J11_TRIALS, j11Verdict } from "./lab/journeys/j11-upload-stream.mjs";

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
  it("J11 compares windows of one stream, so its loss is deterministic", () => {
    assert.equal(journeys.find((j) => j.id === "J11")?.deterministicLoss, true);
  });
  it("J11 runs its trials through the lab and gates on the median of 5", () => {
    const j = journeys.find((x) => x.id === "J11");
    assert.equal(J11_TRIALS, 5);
    assert.equal(j.trials, J11_TRIALS);
    assert.equal(j.verdict([1, 2, 3, 4, 5].map((d) => trial(d)), "bad3g").ok, true);
  });
  const trial = (p90DelayMs, extra = {}) => ({ ok: true, failures: [], metrics: { p90DelayMs, uploadMs: 15000 }, ...extra });
  it("J11 verdict: one or two trials over 1 RTT pass, three fail", () => {
    // next's window on bad3g: a loss recovery in the upload lifts one trial past 1 RTT now and then
    const one = j11Verdict([1, 56, 366, 0, 104].map((d) => trial(d)), 300);
    assert.equal(one.ok, true);
    assert.equal(one.metrics.p90DelayMs, 56);
    assert.deepEqual(one.metrics.trialP90DelayMs, [1, 56, 366, 0, 104]);
    assert.equal(j11Verdict([1, 357, 366, 0, 104].map((d) => trial(d)), 300).ok, true);
    const three = j11Verdict([313, 367, 324, 0, 104].map((d) => trial(d)), 300);
    assert.equal(three.ok, false);
    assert.match(three.failures.join("\n"), /tokens delayed 313 ms \(median of 5 trials' p90\) by the upload > 1 RTT \(300 ms\)/);
    // the limit is 1 RTT inclusive, as for one trial
    assert.equal(j11Verdict([300, 300, 300, 0, 0].map((d) => trial(d)), 300).ok, true);
    assert.equal(j11Verdict([301, 301, 301, 0, 0].map((d) => trial(d)), 300).ok, false);
  });
  it("J11 verdict: head-of-line blocking fails every time", () => {
    // proof/lab-j11-hol: the daemon holds agent_stream while an upload is open (saved runs)
    assert.equal(j11Verdict([12591, 17667, 11495, 16455, 10279].map((d) => trial(d)), 300).ok, false);
    assert.equal(j11Verdict([4579, 3452, 4005, 10230, 4810].map((d) => trial(d)), 265).ok, false);
  });
  it("J11 verdict: a broken or missing trial fails, never passes silently", () => {
    const ok4 = [0, 0, 0, 0].map((d) => trial(d));
    assert.equal(j11Verdict(ok4, 300).ok, false, "4 of 5 trials");
    assert.equal(j11Verdict([...ok4, { ok: false, error: "no result line" }], 300).ok, false);
    assert.equal(j11Verdict([...ok4, trial(0, { ok: false, failures: ["upload failed: x"] })], 300).ok, false);
    assert.equal(j11Verdict([...ok4, trial(null)], 300).ok, false);
    assert.equal(j11Verdict([...ok4, null], 300).ok, false);
    assert.equal(j11Verdict([], 300).ok, false);
  });
  it("deterministic loss drops every Nth arriving data packet instead of netem's random loss", () => {
    assert.deepEqual(shaping("bad3g"), { netem: profiles.bad3g.netem, cmd: `tc qdisc add dev eth0 root netem ${profiles.bad3g.netem} limit 10000` });
    const d = shaping("bad3g", { deterministicLoss: true });
    assert.equal(d.netem, "delay 150ms rate 750kbit");
    assert.doesNotMatch(d.cmd, /loss/);
    assert.match(d.cmd, /root netem delay 150ms rate 750kbit limit 10000 && /);
    // ingress, not egress: a drop on the sender's egress is reported to its TCP, which resends at once
    assert.match(d.cmd, /tc filter add dev eth0 ingress basic match "cmp\(u16 at 2 layer network gt 100\)" action gact pass random determ drop 20$/);
    assert.equal(shaping("loss5", { deterministicLoss: true }).netem, "delay 132500us");
    // a profile without loss is unchanged
    assert.deepEqual(shaping("lan", { deterministicLoss: true }), shaping("lan"));
  });
  it("a lab's network is internal, so nothing downloads over the shaped link", () => {
    assert.deepEqual(labNetworkArgs("lab-x", "10.213.7", ["--label", "k=v"]), ["network", "create", "--internal", "--label", "k=v", "--subnet", "10.213.7.0/24", "lab-x"]);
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
