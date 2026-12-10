// The parts of Sigstore's JavaScript library (sigstore-js) that lib/sigstore-verify.mjs uses: read a
// bundle, get the trust root over TUF, verify. No signing code. Bundled by build/vendor-sigstore.sh.
export { bundleFromJSON } from "@sigstore/bundle";
export { getTrustedRoot } from "@sigstore/tuf";
export { TrustedRoot } from "@sigstore/protobuf-specs";
export { Verifier, toSignedEntity, toTrustMaterial } from "@sigstore/verify";
