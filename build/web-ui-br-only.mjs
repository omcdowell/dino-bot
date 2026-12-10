#!/usr/bin/env node
// The daemon's web UI ships each file once (R2): node build/web-ui-br-only.mjs <webUiDir>
//
// The web UI build writes every large file three times: plain, .gz and .br (30 MB, 22 MB of it the
// plain JavaScript). Where a .br exists this keeps only the .br; the daemon serves it as it is to
// clients that take brotli (every current browser and the desktop app) and decompresses it on the
// fly for the rest (packages/server/src/server/web-ui.ts). index.html stays plain too: the daemon
// rewrites it per request. WEB_UI_BR_ONLY=0 in build-tarball.sh skips this step.
import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir) {
  console.error("usage: web-ui-br-only.mjs <webUiDir>");
  process.exit(2);
}
let removed = 0;
let bytes = 0;
const drop = (p) => {
  try {
    bytes += statSync(p).size;
    rmSync(p);
    removed++;
  } catch {}
};
function walk(d) {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.isFile() && e.name.endsWith(".br")) {
      const plain = p.slice(0, -3);
      drop(`${plain}.gz`);
      if (e.name !== "index.html.br") drop(plain);
    }
  }
}
walk(dir);
console.log(`web UI .br only: removed ${removed} files (${(bytes / 1048576).toFixed(1)} MB)`);
