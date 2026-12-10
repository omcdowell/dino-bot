// The release signature check (R3b): the keyless Sigstore bundle <file>.sigstore.json, made by our
// release workflow at a release tag, verified with Sigstore's JavaScript library (sigstore-js, the
// one npm uses for `npm audit signatures`; bundled in ./vendor/sigstore.mjs) on DinoBot's own Node.
// No key to hold, no cosign download. The same policy as `cosign verify-blob` with
// --certificate-identity-regexp / --certificate-oidc-issuer / --certificate-github-workflow-repository:
//   - the bundle's signature over the file checks out against a Fulcio certificate that chains to
//     Sigstore's trust root, and the signing was logged in Rekor (transparency log) in its lifetime;
//   - the certificate's identity (SAN) matches identityRe (our release.yml at a v* tag);
//   - its OIDC issuer extension is `issuer` (GitHub Actions) and its workflow-repository extension
//     (OID 1.3.6.1.4.1.57264.1.5) is exactly `repo`.
// Trust data: Sigstore's trust root (Fulcio CAs, Rekor/CT keys) over TUF, starting from the root
// bundled in the library and refreshed from tuf-repo-cdn.sigstore.dev into `tufCache` (under the
// data root). Fail closed: if the trust data cannot be refreshed (offline), the check fails; it is
// never skipped.
//
// Self-contained on purpose (only node: builtins and ./vendor/sigstore.mjs): install.sh pins the
// sha256 of both files and runs this as a command before anything is unpacked:
//   node sigstore-verify.mjs --file F --bundle F.sigstore.json --identity-re RE --issuer URL --repo O/R --tuf-cache DIR
//   exit 0: "OK <identity>"; 1: bad or missing signature; 3: trust data unreachable (offline); 2: usage.
import { existsSync, mkdirSync, readFileSync } from "node:fs";

export const WORKFLOW_REPOSITORY_OID = "1.3.6.1.4.1.57264.1.5";

/**
 * Verifies `file` against the Sigstore bundle `bundle` (paths). `trustedRoot` (tests only): a
 * trusted_root.json object used instead of fetching one over TUF.
 * {ok:true, identity} | {ok:false, code: "missing"|"invalid"|"untrusted"|"offline", why}.
 */
export async function verifyRelease({ file, bundle, identityRe, issuer, repo, tufCache, trustedRoot = null, timeoutMs = 10_000 }) {
  if (!identityRe || !issuer || !repo) return { ok: false, code: "invalid", why: "no signer identity to check against" };
  if (!bundle || !existsSync(bundle)) return { ok: false, code: "missing", why: "the release has no signature" };
  const sig = await import("./vendor/sigstore.mjs");
  let parsed;
  try {
    parsed = sig.bundleFromJSON(JSON.parse(readFileSync(bundle, "utf8")));
  } catch (e) {
    return { ok: false, code: "invalid", why: `the signature file is not a Sigstore bundle (${e.message})` };
  }
  let root;
  try {
    if (trustedRoot) root = sig.TrustedRoot.fromJSON(trustedRoot);
    else {
      mkdirSync(tufCache, { recursive: true });
      root = await sig.getTrustedRoot({ cachePath: tufCache, timeout: timeoutMs, retry: { retries: 2 } });
    }
  } catch (e) {
    const cause = e?.cause?.cause?.code ?? e?.cause?.code ?? e?.cause?.message ?? e?.message;
    return { ok: false, code: "offline", why: `could not get Sigstore's trust data from tuf-repo-cdn.sigstore.dev (${cause}); check the internet connection and try again` };
  }
  let signer;
  try {
    const verifier = new sig.Verifier(sig.toTrustMaterial(root));
    signer = verifier.verify(sig.toSignedEntity(parsed, readFileSync(file)), {
      extensions: { issuer },
      oids: [{ oid: { id: WORKFLOW_REPOSITORY_OID.split(".").map(Number) }, value: Buffer.from(repo) }],
    });
  } catch (e) {
    const untrusted = e?.code === "UNTRUSTED_SIGNER_ERROR";
    return { ok: false, code: untrusted ? "untrusted" : "invalid", why: untrusted ? `signed by someone else (${e.message})` : `${e.message}` };
  }
  const san = signer?.identity?.subjectAlternativeName ?? "";
  if (!new RegExp(identityRe).test(san)) return { ok: false, code: "untrusted", why: `signed by someone else (${san || "no identity"})` };
  return { ok: true, identity: san };
}

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(argv[i]);
    if (!m) return null;
    out[m[1]] = m[2] ?? argv[++i];
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const a = args(process.argv.slice(2));
  if (!a?.file || !a.bundle || !a["identity-re"] || !a.issuer || !a.repo || !a["tuf-cache"]) {
    console.error("usage: sigstore-verify.mjs --file F --bundle B --identity-re RE --issuer URL --repo OWNER/REPO --tuf-cache DIR");
    process.exit(2);
  }
  const r = await verifyRelease({ file: a.file, bundle: a.bundle, identityRe: a["identity-re"], issuer: a.issuer, repo: a.repo, tufCache: a["tuf-cache"] });
  if (r.ok) console.log(`OK ${r.identity}`);
  else console.error(r.why);
  process.exit(r.ok ? 0 : r.code === "offline" ? 3 : 1);
}
