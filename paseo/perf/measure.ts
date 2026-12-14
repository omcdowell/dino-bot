// Timing and subprocess helpers for the perf freeze suite (see perf/README.md).
import { spawnSync } from "node:child_process";

/** CPU time (user + system) this process has used, in ms. Time spent waiting for a core that another
 * process holds does not count, so a busy host moves it far less than wall-clock time. */
function cpuMs(): number {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
}

/**
 * Fastest CPU milliseconds per call of `fn` over `samples` batches, after a warm-up (JIT). Each batch
 * runs long enough (>= minBatchMs) that timer resolution does not matter. The fastest batch, not
 * the median, because other processes on the host only ever make a batch slower: the minimum
 * tracks the code and the median tracks the neighbours. Same shape every run, so the suite's run
 * time is stable.
 */
export async function timeOp(
  fn: () => unknown,
  opts: { samples?: number; minBatchMs?: number; warmupMs?: number } = {},
): Promise<number> {
  const samples = opts.samples ?? 15;
  const minBatchMs = opts.minBatchMs ?? 20;
  const warmupMs = opts.warmupMs ?? 300;
  const call = async () => {
    const r = fn();
    if (r instanceof Promise) await r;
  };
  let n = 0;
  const w0 = cpuMs();
  while (cpuMs() - w0 < warmupMs || n < 3) {
    await call();
    n += 1;
  }
  const perCall = (cpuMs() - w0) / n;
  const batch = Math.max(1, Math.ceil(minBatchMs / Math.max(perCall, 1e-6)));
  const times: number[] = [];
  for (let s = 0; s < samples; s += 1) {
    const t0 = cpuMs();
    for (let i = 0; i < batch; i += 1) await call();
    times.push((cpuMs() - t0) / batch);
  }
  return Math.min(...times);
}

/** Fastest CPU ms of a fresh `node <args>` process over `runs` (one untimed run first warms the disk cache). */
export function timeProcess(args: string[], runs = 7): number {
  // The child reports its own CPU time (user + system) on exit, through a preloaded module.
  const hook = `data:text/javascript,${encodeURIComponent(
    'import{writeSync}from"node:fs";process.on("exit",()=>{const u=process.cpuUsage();writeSync(2,"\\n@@cpu="+(u.user+u.system)/1000+"\\n")})',
  )}`;
  const run = () => {
    const r = spawnSync(process.execPath, ["--import", hook, ...args], { encoding: "utf8" });
    const m = /@@cpu=([\d.]+)/.exec(r.stderr);
    if (r.status !== 0 || !m)
      throw new Error(`node ${args.join(" ")} failed: ${r.stderr.slice(-500)}`);
    return Number(m[1]);
  };
  run();
  const times: number[] = [];
  for (let i = 0; i < runs; i += 1) times.push(run());
  return Math.min(...times);
}

/**
 * Modules a fresh node process loads while running `body` (an ES module body). Counted with a
 * module.registerHooks load hook installed before anything else, written to stderr on exit, so
 * it also works for entry points that call process.exit.
 */
export function countModules(body: string, argv: string[] = []): number {
  const script = `
    import module from "node:module";
    import { writeSync } from "node:fs";
    let count = 0;
    module.registerHooks({ load(url, context, nextLoad) { count += 1; return nextLoad(url, context); } });
    process.on("exit", () => writeSync(2, "\\n@@modules=" + count + "\\n"));
    ${body}
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script, "--", ...argv], {
    encoding: "utf8",
  });
  const m = /@@modules=(\d+)/.exec(r.stderr);
  if (!m) throw new Error(`module count missing (exit ${r.status}): ${r.stderr.slice(-500)}`);
  return Number(m[1]);
}
