import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, test } from "vitest";
import { isPidAlive, parseOwnerPid, procStartTime, procState, watchOwner } from "./owner-watch.js";

function manualTimer() {
  let tick: (() => void) | null = null;
  return {
    deps: {
      setInterval: (fn: () => void) => {
        tick = fn;
        return { unref: () => {} };
      },
      clearInterval: () => {
        tick = null;
      },
    },
    tick: () => tick?.(),
    running: () => tick !== null,
  };
}

describe("parseOwnerPid", () => {
  test("unset or empty means no owner", () => {
    expect(parseOwnerPid(undefined)).toBeNull();
    expect(parseOwnerPid("")).toBeNull();
  });

  test("a pid is accepted; anything else refuses to start", () => {
    expect(parseOwnerPid("4242")).toBe(4242);
    expect(() => parseOwnerPid("abc")).toThrow(/PASEO_OWNER_PID must be a process id/);
    expect(() => parseOwnerPid("1")).toThrow(/above 1/);
    expect(() => parseOwnerPid("-5")).toThrow(/must be a process id/);
  });
});

describe("watchOwner", () => {
  test("fires once when the owner exits, and stops polling", () => {
    let alive = true;
    const reasons: string[] = [];
    const timer = manualTimer();
    watchOwner(4242, (reason) => reasons.push(reason), 1000, {
      isAlive: () => alive,
      startTime: () => "100",
      ...timer.deps,
    });
    timer.tick();
    expect(reasons).toEqual([]);
    alive = false;
    timer.tick();
    timer.tick();
    expect(reasons).toEqual(["owner_gone: PASEO_OWNER_PID 4242 has exited"]);
    expect(timer.running()).toBe(false);
  });

  test("a reused pid (alive, other start time) counts as gone", () => {
    let start = "100";
    const reasons: string[] = [];
    const timer = manualTimer();
    watchOwner(4242, (reason) => reasons.push(reason), 1000, {
      isAlive: () => true,
      startTime: () => start,
      ...timer.deps,
    });
    start = "999";
    timer.tick();
    expect(reasons).toEqual([
      "owner_gone: PASEO_OWNER_PID 4242 is now another process (pid reused)",
    ]);
  });

  test("an owner already gone at start fires at once, without a timer", () => {
    const reasons: string[] = [];
    const timer = manualTimer();
    watchOwner(4242, (reason) => reasons.push(reason), 1000, {
      isAlive: () => false,
      startTime: () => null,
      ...timer.deps,
    });
    expect(reasons).toHaveLength(1);
    expect(timer.running()).toBe(false);
  });

  test("stop() ends the watch without firing", () => {
    let alive = true;
    const reasons: string[] = [];
    const timer = manualTimer();
    const watch = watchOwner(4242, (reason) => reasons.push(reason), 1000, {
      isAlive: () => alive,
      startTime: () => null,
      ...timer.deps,
    });
    watch.stop();
    alive = false;
    timer.tick();
    expect(reasons).toEqual([]);
  });

  test("a real process: alive while it runs, gone after SIGKILL", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], {
      stdio: "ignore",
    });
    const pid = child.pid as number;
    expect(isPidAlive(pid)).toBe(true);
    if (process.platform === "linux") expect(procStartTime(pid)).toMatch(/^\d+$/);
    const gone = new Promise<string>((resolve) => watchOwner(pid, resolve, 20));
    child.kill("SIGKILL");
    await once(child, "exit");
    expect(await gone).toMatch(/has exited/);
  });
});

describe("isPidAlive", () => {
  test.runIf(process.platform === "linux")(
    "an unreaped (zombie) owner counts as gone",
    async () => {
      // The parent shell runs a child that exits at once, then sleeps without reaping it.
      const parent = spawn("sh", ["-c", "sh -c 'exit 0' & echo $!; exec sleep 30"], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      const [line] = (await once(parent.stdout!, "data")) as [Buffer];
      const zombie = Number(line.toString().trim());
      try {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline && procState(zombie) !== "Z") {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(procState(zombie)).toBe("Z");
        expect(isPidAlive(zombie)).toBe(false);
      } finally {
        parent.kill("SIGKILL");
      }
    },
  );
});
