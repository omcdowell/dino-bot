// The daemon's test clock (lib/daemon-clock.mjs), loaded into every node process of a layer daemon
// that was started with it (NODE_OPTIONS=--import=<this file>, IOS_SIM_CLOCK_FILE=<control file>).
// Only the wall clock moves: Date.now(), new Date() with no argument and Date() called as a function
// read the real time plus an offset; timers, performance.now() and every Date built from a value are
// untouched. The offset comes from the control file ("<generation> <wall ms to show> <real ms when
// written>"), read at load and then every 50 ms; each process acknowledges a generation it applied
// in "<file>.ack.<pid>", after registering itself in "<file>.proc.<pid>" at load.
import { readFileSync, writeFileSync } from "node:fs";

const file = process.env.IOS_SIM_CLOCK_FILE;
if (file) {
  const RealDate = Date;
  const realNow = RealDate.now.bind(RealDate);
  let offset = 0;
  let generation = null;
  const now = () => realNow() + offset;
  const load = () => {
    let parts;
    try {
      parts = readFileSync(file, "utf8").trim().split(/\s+/).map(Number);
    } catch {
      return;
    }
    const [gen, wall, writtenAt] = parts;
    if (parts.length !== 3 || !parts.every(Number.isFinite) || gen === generation) return;
    offset = wall - writtenAt;
    generation = gen;
    try { writeFileSync(`${file}.ack.${process.pid}`, String(gen)); } catch { /* the run folder went away */ }
  };
  try { writeFileSync(`${file}.proc.${process.pid}`, ""); } catch { /* as above */ }
  load();
  setInterval(load, 50).unref();
  globalThis.Date = new Proxy(RealDate, {
    construct(target, args, newTarget) {
      return Reflect.construct(target, args.length ? args : [now()], newTarget);
    },
    apply() {
      return new RealDate(now()).toString();
    },
    get(target, prop, receiver) {
      return prop === "now" ? now : Reflect.get(target, prop, receiver);
    },
  });
}
