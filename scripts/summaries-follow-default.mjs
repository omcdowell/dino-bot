#!/usr/bin/env node
/**
 * One-off (LS1): makes the bots of this machine follow its summary setting instead of each carrying a copy.
 *
 *   node scripts/summaries-follow-default.mjs                 what it would change (writes nothing)
 *   node scripts/summaries-follow-default.mjs --apply         does it, after writing a backup
 *   node scripts/summaries-follow-default.mjs --undo <backup> puts back what --apply changed
 *
 *   --bot <profile>        also this profile, whatever compactor it names (repeatable)
 *   --bots-root <dir>      default: PASEO_BOTS_ROOT, else ~/.dinobot/data/bots
 *   --optchat-home <dir>   default: OPTCHAT_HOME, else ~/.optchat
 *
 * --apply takes `compactor` out of every profile whose compactor is the machine's setting now, then sets that setting to
 * the newest Sonnet, medium. A profile with another compactor keeps it. Every other key and file stays as it is.
 * It needs a Claude summary setting: it never moves a machine to another provider.
 * Run it after the DinoBot that knows such profiles is deployed (an older pi-optchat refuses them), and --undo before
 * going back to an older one.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const NEWEST = { provider: "anthropic", model: "claude-sonnet", thinking: "medium" };
const { values: o } = parseArgs({
  options: {
    apply: { type: "boolean", default: false },
    undo: { type: "string" },
    bot: { type: "string", multiple: true, default: [] },
    "bots-root": { type: "string" },
    "optchat-home": { type: "string" },
  },
});
const botsRoot = o["bots-root"] ?? process.env.PASEO_BOTS_ROOT ?? join(homedir(), ".dinobot", "data", "bots");
const optchat = o["optchat-home"] ?? process.env.OPTCHAT_HOME ?? join(homedir(), ".optchat");
const settingsFile = join(botsRoot, ".settings.json");
const configFile = (profile) => join(optchat, "profiles", profile, "config.json");

const read = (path) => JSON.parse(readFileSync(path, "utf8"));
function write(path, value, mode = statSync(path).mode & 0o777) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}
const same = (a, b) => !!a && !!b && a.provider === b.provider && a.model === b.model && a.thinking === b.thinking;
const name = (c) => (c ? `${c.provider}/${c.model} ${c.thinking}` : "none");
/** A setup pick of Claude Code's as profiles name it. */
const asProfile = (c) => (c?.provider === "claude-code" ? { ...c, provider: "anthropic", model: c.model.startsWith("claude-") ? c.model : `claude-${c.model}` } : c);
function fail(message) {
  console.error(message);
  process.exit(1);
}

function undo(file) {
  const backup = read(file);
  for (const [profile, compactor] of Object.entries(backup.profiles)) {
    const path = configFile(profile);
    if (!existsSync(path)) console.log(`${profile}: gone, left out`);
    else {
      const config = read(path);
      if (config.compactor !== undefined) console.log(`${profile}: has its own choice since (${name(config.compactor)}), kept`);
      else {
        write(path, { ...config, compactor });
        console.log(`${profile}: ${name(compactor)} again`);
      }
    }
  }
  const settings = read(settingsFile);
  if (!same(settings.models?.compaction, NEWEST)) return console.log(`machine: changed since (${name(settings.models?.compaction)}), kept`);
  settings.models.compaction = backup.machine;
  write(settingsFile, settings);
  console.log(`machine: ${name(backup.machine)} again`);
}

function migrate() {
  if (!existsSync(settingsFile)) fail(`No ${settingsFile}: choose the models in the app first.`);
  const settings = read(settingsFile);
  const machine = settings.models?.compaction;
  const now = asProfile(machine);
  if (now?.provider !== "anthropic" || !/^claude-/.test(now.model)) fail(`This machine's summaries are not on Claude (${name(machine)}): nothing changed.`);
  const profiles = {};
  const names = readdirSync(join(optchat, "profiles")).filter((p) => existsSync(configFile(p)));
  for (const wanted of o.bot) if (!names.includes(wanted)) fail(`No profile ${wanted}.`);
  // Everything is read before anything is written: a file that does not parse stops it here.
  const configs = new Map(names.map((p) => [p, read(configFile(p))]));
  for (const [profile, { compactor }] of configs) {
    const moves = compactor && (same(compactor, now) || same(compactor, NEWEST) || o.bot.includes(profile));
    if (moves) profiles[profile] = compactor;
    console.log(`${profile}: ${!compactor ? "follows the machine already" : moves ? `${name(compactor)} -> follows the machine` : `own choice kept (${name(compactor)})`}`);
  }
  console.log(`machine: ${name(machine)}${same(machine, NEWEST) ? " already" : ` -> ${name(NEWEST)} (the newest Sonnet)`}`);
  if (!o.apply) return console.log("\nNothing was written. Add --apply to do it.");
  const dir = join(optchat, "backups");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `summaries-follow-default-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(file, `${JSON.stringify({ machine, profiles }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  for (const profile of Object.keys(profiles)) {
    const { compactor: _taken, ...rest } = configs.get(profile);
    write(configFile(profile), rest);
  }
  settings.models.compaction = { ...NEWEST };
  write(settingsFile, settings);
  console.log(`\nDone. To undo: node scripts/summaries-follow-default.mjs --undo ${file}`);
}

if (o.undo) undo(o.undo);
else migrate();
