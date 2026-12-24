// `dinobot rollback`: put the previous version back, offline. `update` keeps it as
// ~/.<id>/previous.tar.zst + previous.json (or, from an update before that or --keep-app-old, the
// whole app.old folder). Same steps as update's swap: check the archive's own sha256, unpack next to
// the current app, check its Node runs, wait until no bot is mid-turn (--now: no wait), keep the
// current version as the new previous.tar.zst (so a second rollback undoes the first), swap, run the
// restored version's post-update step, restart the daemon, and put the current one back if the
// restored one does not become ready. Config, password, bots and sign-ins are untouched; the phone
// stays paired (same checks as update).
//
//   dinobot rollback [--now]
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { probeHostFor, readEnvFile } from "./config.mjs";
import { sha256File } from "./pack-download.mjs";
import { describeDrift, pairingDrift, pairingIdentity } from "./pairing-identity.mjs";
import { waitForReady } from "./ready.mjs";
import { startServices } from "./service.mjs";
import { makeSay } from "./tui.mjs";
import { appVersion, botRestartWaitIdle, IDLE_TIMEOUT, packPrevious, previousPaths, restartDaemon, runPostUpdate, untarZst } from "./update.mjs";
import { PRODUCT, PRODUCT_ID, readJson, refusal, run, writeJson } from "./util.mjs";

const say = makeSay();

/** `deps` (tests): startServices, waitForReady, daemonUp, waitIdle. Returns {ok, from?, to?, ...}. */
export async function rollback(L, { now = false, env = process.env } = {}, deps = {}) {
  const start = deps.startServices ?? startServices;
  const ready_ = deps.waitForReady ?? waitForReady;
  const state = readJson(L.state);
  if (!state) {
    say(`Not set up yet: run the ${PRODUCT} installer first.`);
    return { ok: false };
  }
  const waitIdle = deps.waitIdle ?? (() => botRestartWaitIdle(L, env));
  const daemonUp = deps.daemonUp ?? (async () => (await ready_({ port: state.port, host: probeHostFor(readEnvFile(L.envFile).PASEO_LISTEN), timeoutMs: 3000 })).ready);
  const { archive, meta } = previousPaths(L);
  const legacy = join(L.root, "app.old");
  const prev = readJson(meta, null);
  const fromArchive = existsSync(archive) && prev;
  if (!fromArchive && !existsSync(join(legacy, "node", "bin", "node"))) {
    say(`No previous version is kept (${archive}): nothing to roll back to. Nothing changed.`);
    return { ok: false, nothing: true };
  }
  const current = appVersion(L.app) ?? "?";
  const currentManifest = readJson(join(L.app, "MANIFEST.json"), {});
  const identityBefore = pairingIdentity({ paseoHome: L.paseoHome, envFile: L.envFile });
  const next = join(L.root, "app.new");
  rmSync(next, { recursive: true, force: true });
  if (fromArchive) {
    // The archive is ours (written by update), but a disk error or a half-copied home must not unpack.
    const got = await sha256File(archive);
    if (prev.archiveSha256 && got !== prev.archiveSha256) {
      say(`${archive} is damaged (its checksum changed); nothing changed.`);
      return { ok: false, damaged: true };
    }
    mkdirSync(next, { recursive: true });
    const un = await untarZst(archive, next);
    if (un.code !== 0 || !existsSync(join(next, "node", "bin", "node"))) {
      rmSync(next, { recursive: true, force: true });
      say(`Could not unpack ${archive} (${un.stderr.trim().slice(0, 200) || "no Node inside"}); nothing changed.`);
      return { ok: false };
    }
  } else renameSync(legacy, next);
  const target = appVersion(next) ?? prev?.version ?? "?";
  // (app.old put back where it was if we stop before the swap)
  const giveUp = (why) => {
    if (fromArchive) rmSync(next, { recursive: true, force: true });
    else renameSync(next, legacy);
    say(`${why} Nothing changed.`);
  };
  const probe = await run(join(next, "node", "bin", "node"), ["-v"]);
  if (probe.code !== 0) {
    giveUp(`The previous version's Node does not run on this computer${refusal(probe) ? ` (${refusal(probe)})` : ""}.`);
    return { ok: false };
  }
  say(`Rolling back ${PRODUCT} ${current} -> ${target} (from ${fromArchive ? archive : legacy}; no download).`);

  if (now) say("--now: restarting without waiting for bots; any bot mid-turn is cut off.");
  else if (await daemonUp()) {
    say(`Waiting until no bot is mid-turn (up to ${IDLE_TIMEOUT.replace("m", " minutes")}); \`${PRODUCT_ID} rollback --now\` restarts without waiting.`);
    const w = await waitIdle();
    if (w.code !== 0 && ![3, 4, 5].includes(w.code)) {
      giveUp(`Could not check whether a bot is mid-turn (${w.why ?? w.result?.error ?? `bot-restart exit ${w.code}`}). Run \`${PRODUCT_ID} rollback --now\` to restart anyway.`);
      return { ok: false, idleUnknown: true };
    }
    if (w.code !== 0) {
      giveUp(`Bots are still mid-turn or the check failed (${w.why ?? w.result?.error ?? `bot-restart exit ${w.code}`}). Run \`${PRODUCT_ID} rollback\` again, or with --now.`);
      return { ok: false, busy: true };
    }
    if (w.result?.daemon === "not running" && (await daemonUp())) {
      giveUp(`Could not check whether a bot is mid-turn (port ${state.port} answers, but no daemon runs in ${L.paseoHome}). Run \`${PRODUCT_ID} rollback --now\` to restart anyway.`);
      return { ok: false, idleUnknown: true };
    }
  }

  // Keep the current version as the next "previous" (a second rollback undoes this one), written
  // beside the old archive so nothing is lost if this stops half-way.
  const swapped = join(L.root, "app.rollback");
  rmSync(swapped, { recursive: true, force: true });
  const keepInfo = { tarballSha256: state.tarballSha256 ?? null, tarballFormat: state.tarballFormat ?? null, version: current, built: currentManifest.built ?? null };
  renameSync(L.app, swapped);
  renameSync(next, L.app);
  const putBack = async () => {
    renameSync(L.app, next);
    renameSync(swapped, L.app);
    await runPostUpdate(L, env, { inProcess: true, quiet: true });
    if (fromArchive) rmSync(next, { recursive: true, force: true });
    else renameSync(next, legacy);
  };
  const hook = await runPostUpdate(L, env);
  if (!hook.ok) {
    say(`The previous version's setup step failed (${hook.why}); keeping ${current}. The daemon was not restarted.`);
    await putBack();
    return { ok: false, rolledBack: false, postUpdate: hook.why };
  }
  const drift = pairingDrift(identityBefore, pairingIdentity({ paseoHome: L.paseoHome, envFile: L.envFile }));
  if (drift.length) {
    say(`STOPPED before the restart: the rollback would change the ${describeDrift(drift)}, and the phone would have to pair again. Keeping ${current}.`);
    await putBack();
    return { ok: false, pairingDrift: drift };
  }
  const notStarted = await restartDaemon(start, L, state.serviceMode);
  const denv = readEnvFile(L.envFile);
  const ready = notStarted ? { ready: false } : await ready_({ port: state.port, host: probeHostFor(denv.PASEO_LISTEN), timeoutMs: 90_000 });
  if (!ready.ready) {
    say(`${target} did not start${notStarted ? ` (${notStarted})` : ""}; going back to ${current}.`);
    await putBack();
    const backNotStarted = await restartDaemon(start, L, state.serviceMode);
    const back = backNotStarted ? { ready: false } : await ready_({ port: state.port, host: probeHostFor(denv.PASEO_LISTEN), timeoutMs: 90_000 });
    say(back.ready ? `${current} is running again.` : `${current} is back, but the daemon ${backNotStarted ? `could not be started (${backNotStarted})` : "is not answering"}: run \`${PRODUCT_ID} doctor\`.`);
    return { ok: false, restored: true };
  }
  const packed = await packPrevious(L, swapped, keepInfo);
  if (packed.ok) rmSync(swapped, { recursive: true, force: true });
  else say(`Could not keep ${current} as ${archive} (${packed.why}); it stays in ${swapped}.`);
  writeJson(L.state, { ...readJson(L.state), tarballSha256: prev?.tarballSha256 ?? null, tarballFormat: prev?.tarballFormat ?? state.tarballFormat, updatedAt: new Date().toISOString(), rolledBackFrom: current }, 0o600);
  say(`Rolled back ${PRODUCT} ${current} -> ${target}. Your phone stays paired. \`${PRODUCT_ID} rollback\` again returns to ${current}; \`${PRODUCT_ID} update\` gets the newest.`, "ok");
  return { ok: true, from: current, to: target };
}
