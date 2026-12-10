// A stand-in for keyless release signing in install.sh tests (never the real check): a real keyless
// bundle needs GitHub's OIDC token, so here the tarball's "Node" plays the verifier that install.sh
// runs (lib/sigstore-verify.mjs) and the "bundle" says which file and identity it vouches for.
// install.sh still does everything for real: takes the Node and the verifier files out of the
// tarball, checks them against the sha256s stamped into it, passes the pinned identity, and acts on
// the exit code (0 good, 1 bad, 3 no trust data). The real library is tested in signing.test.mjs
// against real bundles (test/fixtures/sigstore).
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stampSigning } from "../build/stamp-signing.mjs";
import { identityRegexp, SIGNING } from "../lib/signature.mjs";

/** The tarball's node/bin/node: the verifier when run on sigstore-verify.mjs, else the wizard. */
export const FAKE_NODE = `#!/bin/sh
case "\${2:-}" in
  */sigstore-verify.mjs)
    shift 2
    while [ $# -gt 0 ]; do
      case "$1" in --file) F=$2 ;; --bundle) B=$2 ;; --identity-re) RE=$2 ;; --issuer) ISS=$2 ;; --repo) REPO=$2 ;; --tuf-cache) TUF=$2 ;; esac
      shift 2
    done
    [ -n "\${FAKE_VERIFIER_LOG:-}" ] && printf 'file=%s\\nbundle=%s\\nidentity-re=%s\\nissuer=%s\\nrepo=%s\\ntuf-cache=%s\\n' "$F" "$B" "$RE" "$ISS" "$REPO" "$TUF" >"$FAKE_VERIFIER_LOG"
    grep -q '"offline"' "$B" && { echo "could not get Sigstore's trust data from tuf-repo-cdn.sigstore.dev (ENOTFOUND); check the internet connection and try again" >&2; exit 3; }
    S=$( (sha256sum "$F" 2>/dev/null || shasum -a 256 "$F") | cut -d' ' -f1)
    grep -q "\\"$S\\"" "$B" || { echo "signature verification failed" >&2; exit 1; }
    ID=$(sed -n 's/.*"identity": *"\\([^"]*\\)".*/\\1/p' "$B")
    printf '%s' "$ID" | grep -Eq "$RE" || { echo "signed by someone else ($ID)" >&2; exit 1; }
    echo "OK $ID"; exit 0 ;;
esac
echo "WIZARD REACHED $* format=$DINOBOT_TARBALL_FORMAT"
[ -n "\${DINOBOT_HOME:-}" ] && echo wizard >"$DINOBOT_HOME/wizard-ran"
exit 0
`;
const VERIFIER_FILES = { "lib/sigstore-verify.mjs": "// test stand-in\n", "lib/vendor/sigstore.mjs": "// test stand-in\n" };
const sha = (b) => createHash("sha256").update(b).digest("hex");
export const GOOD_IDENTITY = `https://github.com/${SIGNING.repo}/${SIGNING.workflow}@refs/tags/v9.9.9`;

export function testSigner(dir) {
  // The verifier files as they will sit in the tarball, also the tree stamp-signing hashes.
  const root = join(dir, "verifier-root");
  for (const [f, body] of Object.entries(VERIFIER_FILES)) {
    mkdirSync(join(root, f, ".."), { recursive: true });
    writeFileSync(join(root, f), body);
  }
  const nodeSha = sha(FAKE_NODE);
  const cfg = { ...SIGNING, mode: "sigstore", verifier: { ...SIGNING.verifier, nodeSha256: Object.fromEntries(Object.keys(SIGNING.verifier.nodeSha256).map((k) => [k, nodeSha])) } };
  return {
    cfg,
    /** Writes node/bin/node and installer/lib/<verifier files> into a staged tarball tree. */
    stage(stageDir, { node = FAKE_NODE, verifier = VERIFIER_FILES } = {}) {
      mkdirSync(join(stageDir, "node", "bin"), { recursive: true });
      writeFileSync(join(stageDir, "node", "bin", "node"), node);
      chmodSync(join(stageDir, "node", "bin", "node"), 0o755);
      for (const [f, body] of Object.entries(verifier)) {
        mkdirSync(join(stageDir, "installer", f, ".."), { recursive: true });
        writeFileSync(join(stageDir, "installer", f), body);
      }
    },
    /** <file>.sigstore.json vouching for this file's bytes, by `identity` (default: our workflow at a tag). */
    sign(file, { identity = GOOD_IDENTITY, offline = false } = {}) {
      writeFileSync(`${file}.sigstore.json`, JSON.stringify({ mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json", test: offline ? "offline" : sha(readFileSync(file)), identity }));
    },
    /** install.sh text that pins the fake Node and these verifier files. */
    stamp(sh) {
      return stampSigning(sh, cfg, root);
    },
    identityRe: identityRegexp(cfg),
  };
}
