// J9 (journey): a scheduled job runs and sends exactly one notification, on the real clock with
// real processes, through the same sender the daemon uses (botDmSender → bot-dm). bot-dm itself
// is a stand-in that appends each DM to a file (it needs a running Paseo daemon to deliver), so
// "one notification" is one line there. Also: a daemon restart right after the run does not fire
// it again, and a run that hangs is stopped and reported exactly once.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { botDmSender, ulid } from "../server/bot-dm-send";
import { BotScheduler } from "../server/schedules/scheduler";
import { ScheduleFiles } from "../server/schedules/store";

const ROOT = join(process.cwd(), ".test-tmp-j9-schedule");
rmSync(ROOT, { recursive: true, force: true });
mkdirSync(ROOT, { recursive: true });
after(() => rmSync(ROOT, { recursive: true, force: true }));
const SINK = join(ROOT, "dms.jsonl");
const BOT_DM = join(ROOT, "bot-dm");
writeFileSync(
  BOT_DM,
  `#!/usr/bin/env node\nrequire("node:fs").appendFileSync(${JSON.stringify(SINK)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`,
);
chmodSync(BOT_DM, 0o755);
const env: NodeJS.ProcessEnv = { ...process.env, HOME: ROOT, DINOBOT_HOME: join(ROOT, ".dinobot"), PASEO_BOTS_BOT_DM: BOT_DM };
const files = new ScheduleFiles(env);
const dms = (): string[][] => (existsSync(SINK) ? readFileSync(SINK, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

async function until(check: () => boolean, what: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const scheduler = () =>
  new BotScheduler({
    files,
    notify: ({ to, from, text }) => botDmSender(env, { from, kind: "info" })({ to, id: ulid(), text }),
    fallbackNotify: "coordinator",
  });

test("J9: a scheduled job runs and sends exactly one notification", async () => {
  // Every minute, anchored so the next slot is 1.5 s from now.
  files.save({
    name: "j9",
    every: "1min",
    command: [BOT_DM, "owner", "--from", "worker:bot-schedule.j9", "--kind", "report", "--text", "j9 ran"],
    timeoutSec: 30,
    createdAt: new Date(Date.now() - 60_000 + 1500).toISOString(),
  });
  const first = scheduler();
  first.start();
  await until(() => files.state("j9").history.some((r) => r.status === "ok"), "the run to finish");
  first.stop();
  // Daemon restart within the same minute: the slot is not fired again.
  const second = scheduler();
  await second.tick();
  await second.tick();
  await second.idle();
  second.stop(); // as the daemon does on dispose: gives up the owner lock for the next test's scheduler
  const got = dms();
  assert.equal(got.length, 1, JSON.stringify(got));
  assert.deepEqual(got[0].slice(0, 2), ["owner", "--from"]);
  assert.equal(files.state("j9").history.length, 1);
  files.remove("j9");
});

test("J9: a run that hangs is stopped at its limit and reported exactly once", async () => {
  rmSync(SINK, { force: true });
  files.save({
    name: "j9-hang",
    every: "1min",
    command: ["/bin/sh", "-c", "sleep 600"],
    timeoutSec: 1,
    notify: "owner",
    createdAt: new Date(Date.now() - 60_000 + 500).toISOString(),
  });
  const s = scheduler();
  s.start();
  await until(() => files.state("j9-hang").history.some((r) => r.status === "timeout"), "the time limit");
  await until(() => dms().length >= 1, "the report");
  await s.tick();
  s.stop();
  await s.idle();
  await scheduler().tick();
  const got = dms();
  assert.equal(got.length, 1, JSON.stringify(got));
  assert.equal(got[0][0], "owner");
  assert.ok(got[0].includes("worker:bot-schedule.j9-hang"));
  assert.match(got[0].at(-1)!, /stopped: it ran past its 1 s time limit/);
});
