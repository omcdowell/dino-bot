// J12 (R11): a link drop in the middle of a photo upload -> the retry (same resumeKey, as the outbox
// does) continues from the bytes the daemon holds, and the stored file is intact.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const PHOTO_BYTES = 800 * 1024;
const DROP_AT_BYTES = 300 * 1024;
const DOWN_MS = 5_000;

export default {
  id: "J12",
  title: "link drop mid-upload -> retry resumes from the daemon's offset, file intact",
  gate: "release",
  profiles: ["bad3g", "loss5"],
  async run({ driver, link, waitFor, now, sleepUntil }) {
    const failures = [];
    await driver.connect();
    const bytes = randomBytes(PHOTO_BYTES);
    const resumeKey = `j12-${now()}`;
    let sent = 0;
    let firstProgressOfRetry = null;
    let attempt = 0;
    const tStart = now();
    let dropped = false;
    let result = null;
    const attempts = [];
    while (!result && attempt < 6) {
      attempt += 1;
      const thisAttempt = attempt;
      try {
        result = await driver.upload({
          fileName: "photo.jpg",
          mimeType: "image/jpeg",
          bytes,
          resumeKey,
          onProgress: (s) => {
            if (thisAttempt > 1 && firstProgressOfRetry === null) firstProgressOfRetry = s;
            sent = s;
            if (!dropped && s >= DROP_AT_BYTES) {
              dropped = true;
              link.down();
              const tDown = now();
              void sleepUntil(tDown + DOWN_MS).then(() => { link.up(); driver.networkRegained(); });
            }
          },
        });
      } catch (e) {
        attempts.push(String(e?.message ?? e).slice(0, 120));
        await driver.whenUp();
      }
    }
    const totalMs = now() - tStart;
    if (!result?.file) failures.push(`upload did not finish: ${result?.error ?? attempts.join(" | ")}`);
    let intact = false;
    if (result?.file) {
      const p = result.file.path.replace(/^\/work\/home\//, "/srvhome/");
      const got = createHash("sha256").update(readFileSync(p)).digest("hex");
      intact = got === createHash("sha256").update(bytes).digest("hex");
      if (!intact) failures.push("stored file differs from the photo");
    }
    if (!dropped) failures.push("the link never dropped (upload finished before the drop point)");
    if (attempt < 2) failures.push("the first attempt survived the drop: nothing to resume");
    if ((firstProgressOfRetry ?? 0) < DROP_AT_BYTES / 2) failures.push(`retry started at ${firstProgressOfRetry ?? 0} B, not from the daemon's offset`);
    return { failures, metrics: { attempts: attempt, errors: attempts, resumedFromBytes: firstProgressOfRetry, totalMs: Math.round(totalMs), intact, lastSent: sent } };
  },
};
