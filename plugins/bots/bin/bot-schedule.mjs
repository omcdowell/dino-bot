#!/usr/bin/env node
// bot-schedule: bot schedules run by the DinoBot daemon (list, pause/resume, migrate from systemd
// timers and back). Logic in ../server/schedules/cli.ts, run by Node's type stripping, like
// bin/bot-dm.mjs. Symlink this file onto PATH.
const emitWarning = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  const code = typeof rest[0] === 'object' ? rest[0]?.code : rest[1];
  if (code === 'MODULE_TYPELESS_PACKAGE_JSON') return;
  return emitWarning.call(this, warning, ...rest);
};

const { main } = await import('../server/schedules/cli.ts');
process.exitCode = await main();
