#!/usr/bin/env node
// Stamps lib/signing.json into an install.sh copy (the SIGNING_MODE, SIGNER_*, NODE_SHA256S,
// VERIFIER_SHA256S, COSIGN_* lines), so the shell installer and lib/signature.mjs check exactly the
// same identity, and install.sh knows the sha256 of the Node and the verifier files it will run from
// the (not yet verified) tarball.
//   node build/stamp-signing.mjs <install.sh> [signing.json]     (in place)
// test/signing.test.mjs checks the checked-in install.sh is already stamped (no drift).
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { identityRegexp } from "../lib/signature.mjs";

const HERE = join(import.meta.dirname, "..");

/** "installer/lib/x.mjs=<sha256> …" for the verifier files, hashed from this tree's lib/. */
export function verifierSha256s(cfg, root = HERE) {
  return cfg.verifier.files
    .map((f) => {
      if (!/^installer\/lib\/[A-Za-z0-9._/-]+$/.test(f)) throw new Error(`verifier file must be under installer/lib/: ${f}`);
      return `${f}=${createHash("sha256").update(readFileSync(join(root, f.replace(/^installer\//, "")))).digest("hex")}`;
    })
    .join(" ");
}

export function stampSigning(sh, cfg, root = HERE) {
  if (/'/.test(identityRegexp(cfg))) throw new Error("identity regexp must not contain a single quote");
  const lines = {
    SIGNING_MODE: `"${cfg.mode}"`,
    SIGNER_REPO: `"${cfg.repo}"`,
    SIGNER_IDENTITY_RE: `'${identityRegexp(cfg)}'`,
    SIGNER_ISSUER: `"${cfg.issuer}"`,
    SIG_SUFFIX: `"${cfg.bundleSuffix}"`,
    NODE_SHA256S: `"${Object.entries(cfg.verifier.nodeSha256).map(([k, v]) => `${k}=${v}`).join(" ")}"`,
    VERIFIER_SHA256S: `"${verifierSha256s(cfg, root)}"`,
    COSIGN_VERSION: `"${cfg.cosign.version}"`,
    COSIGN_SHA256S: `"${Object.entries(cfg.cosign.sha256).map(([k, v]) => `${k}=${v}`).join(" ")}"`,
  };
  for (const [k, v] of Object.entries(lines)) if (k !== "SIGNER_IDENTITY_RE" && /["$`\\]/.test(v.slice(1, -1))) throw new Error(`${k} must not contain shell quoting: ${v}`);
  let out = sh;
  for (const [k, v] of Object.entries(lines)) {
    const re = new RegExp(`^${k}=("[^"]*"|'[^']*')`, "m");
    if (!re.test(out)) throw new Error(`install.sh has no ${k}= line`);
    out = out.replace(re, () => `${k}=${v}`);
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [file, cfgPath = join(HERE, "lib", "signing.json")] = process.argv.slice(2);
  if (!file) { console.error("usage: stamp-signing.mjs <install.sh> [signing.json]"); process.exit(2); }
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  writeFileSync(file, stampSigning(readFileSync(file, "utf8"), cfg));
}
