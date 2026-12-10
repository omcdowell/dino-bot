// Contract C3: payload and size budgets (budgets.json). Pure functions, so the root suite can pin
// the rules without Docker (test/lab-c3.test.mjs); lab.mjs and size-report.mjs call them on real
// measurements.
//   status: "pass" (within target, or within ceiling when there is no target), "over-target" (within
//   the ceiling but not yet at the target: reported, not a failure), "fail" (over the ceiling),
//   "missing" (no measurement: a failure, so a broken measurement never passes silently)

export function judge(key, value, { ceiling, target } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value)) return { key, value: null, ceiling, target, status: "missing" };
  const status = value > ceiling ? "fail" : target != null && value > target ? "over-target" : "pass";
  return { key, value, ceiling, target, status };
}

export function checkBench(results, budgets) {
  const out = [];
  const p = results.profiles ?? {};
  const w = budgets.wire;
  const at = (profile) => p[profile];
  if (at(w.connectRxBytes.profile)) out.push(judge("wire.connectRxBytes", at(w.connectRxBytes.profile).connect.rxBytes?.median, w.connectRxBytes));
  if (at(w.connectTxBytes.profile)) out.push(judge("wire.connectTxBytes", at(w.connectTxBytes.profile).connect.txBytes?.median, w.connectTxBytes));
  if (at(w.streamRxBytes.profile)) out.push(judge("wire.streamRxBytes", at(w.streamRxBytes.profile).stream.rxBytes?.median, w.streamRxBytes));
  for (const [profile, b] of Object.entries(budgets.latency.connectMedianMs))
    if (at(profile)) out.push(judge(`latency.connectMedianMs.${profile}`, at(profile).connect.ms?.median, b));
  for (const [profile, b] of Object.entries(budgets.latency.firstTokenMedianMs))
    if (at(profile)) out.push(judge(`latency.firstTokenMedianMs.${profile}`, at(profile).stream.firstTokenMs?.median, b));
  return out;
}

// sizes: { iosBundleBytes?, iosBundleGzBytes?, webBundleBytes?, linuxTarballBytes?, macTarballBytes? }
// Only the keys present are judged (an export or a tarball is measured where it is built).
export function checkSizes(sizes, budgets) {
  return Object.entries(budgets.size)
    .filter(([k]) => k in sizes)
    .map(([k, b]) => judge(`size.${k}`, sizes[k], b));
}

export const failed = (checks) => checks.filter((c) => c.status === "fail" || c.status === "missing");
