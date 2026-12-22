# Releases and verification

## What a download is checked against

Downloads fail closed, twice, before anything is unpacked (`install.sh` and `dinobot update` alike):

1. **checksum**: `<tarball>.sha256` from the same release must be there and match;
2. **signature**: `<tarball>.sigstore.json`, a keyless Sigstore bundle made by
   `.github/workflows/release.yml` at a `v*` tag (`cosign sign-blob` with GitHub's OIDC token; no
   signing secret). Checked with Sigstore's JavaScript library (`lib/sigstore-verify.mjs`, the
   library bundled in `lib/vendor/sigstore.mjs`) on DinoBot's own Node, against the identity pinned
   in `install.sh`: this repo's release workflow at a `v*` tag, GitHub Actions as issuer, this repo
   as workflow repository. Sigstore's trust root comes over TUF from tuf-repo-cdn.sigstore.dev,
   starting from the root bundled in the library, cached in `<data root>/tools/sigstore-js`.
   Offline, the check fails ("could not check the download's signature"); it is never skipped.
   `--verify=cosign` / `DINOBOT_VERIFY=cosign` (kept for one release) checks the same bundle with
   cosign v3 instead.

**Install order** (install.sh runs before Node is on the computer): download the tarball, its
`.sha256` and `.sigstore.json`; check the checksum; take only `node/bin/node` and the two verifier
files out of the tarball into `<data root>/download/verifier`; check them against sha256s stamped
into `install.sh` (`NODE_SHA256S`: nodejs.org's own `bin/node` for the pinned version, from
`lib/signing.json` `verifier.nodeSha256`; `VERIFIER_SHA256S`: the files in `lib/`); run that Node
and verifier on the tarball; only then unpack. The trust root is `install.sh` itself, as with the
cosign pins, so nothing else is downloaded. An `install.sh` therefore checks only tarballs of its
own release (or one with the same Node and verifier): to install an older release, use that
release's `install.sh`, or `--verify=cosign`. When `build/sources.json` moves Node, re-pin
`verifier.nodeSha256` (the release workflow fails until the tarballs' `node/bin/node` match).

Downloads are HTTPS only (`curl --proto =https --tlsv1.2`). See [SECURITY.md](../SECURITY.md) for
checking a download by hand.

One place for signing: `lib/signing.json` (mode `sigstore`|`cosign`|`off`; the repo, workflow,
tag pattern and issuer; the verifier's Node and file pins; for `--verify=cosign` the cosign pin).
`build/vendor-sigstore.sh` rebuilds `lib/vendor/sigstore.mjs` from the versions pinned in
`build/sigstore/` (`--check`: reproducible).
`build/stamp-signing.mjs` stamps it into `install.sh` (the tarball build does this;
`test/signing.test.mjs` fails on drift).

Development flags: `DINOBOT_ALLOW_UNSIGNED=1` (local builds: no signature, checksum still required;
the e2e scripts set it), `DINOBOT_ALLOW_UNVERIFIED=1` (neither), `DINOBOT_COSIGN=<path>` picks cosign, `DINOBOT_BASE_URL=file:///dir` or `https://…` installs from another folder or host,
`DINOBOT_TARBALL=<file|url>` installs one tarball.

## What a release contains

Every target has two archives of the same tree: `dinobot-<os>-<arch>.tar.zst` (zstd -19
--long=27) and `dinobot-<os>-<arch>.tar.gz`, each with its own `.sha256` and `.sigstore.json`.
`install.sh` takes the `.tar.zst` when the computer has `zstd` (Ubuntu and Fedora desktops,
Homebrew), else the `.tar.gz` (`DINOBOT_FORMAT=gz` forces it); a release without a `.tar.zst` falls
back to the `.tar.gz`. `dinobot update` fetches the same kind the install got (`state.json`
`tarballFormat`) and unpacks a `.tar.zst` with the bundled Node's zstd, so it needs no `zstd`.

`cosign-<os>-<arch>.zst` / `.gz` are sigstore's cosign binaries, compressed by the release job
(`build/cosign-assets.sh`), used only by `--verify=cosign` (kept for one release, then removed with
the cosign path). The default check downloads nothing besides the ~10 KB `.sigstore.json` and, once, Sigstore's
TUF metadata (tens of KB).

## Updates, resuming and rollback

`dinobot update` downloads with `lib/pack-download.mjs` (`downloadPack`): the bytes go to
`<file>.part` beside a `<file>.part.json` naming the release file (URL and sha256). A download cut
off part-way resumes with an HTTP Range request on the next run; a `.part` of another release is
dropped; the finished file must match its sha256. It is written per "pack" so split packs can use
the same call.

After a successful update the old version is kept as `~/.dinobot/previous.tar.zst` (zstd, with
`previous.json`: version, its own sha256) instead of a full `app.old` copy. `dinobot rollback`
puts it back without the network (checks the archive, unpacks, waits for idle bots unless
`--now`, swaps, restarts, and returns to the current version if the old one does not start); a
second rollback undoes the first. `dinobot update --keep-app-old` (or `DINOBOT_KEEP_APP_OLD=1`,
also honoured by `install.sh`) keeps the old `app.old` folder instead, for one release.

What makes the archives small (`build/build-tarball.sh`): `build/prune-stage.mjs` drops source maps,
type declarations, package READMEs/changelogs and unreferenced `src`/`test` folders from every
`node_modules` tree (licences, entry points, pi skills, `typescript`, npm and node-gyp stay;
`PRUNE=0` keeps all). The Node binary is left byte-identical to nodejs.org's; `STRIP_NODE=1` strips
the Linux one of its symbol table (about 18 MB, 4 MB compressed). linux-x64, 31 Oct: 173.5 MB
`.tar.gz` before; 139.4 MB `.tar.gz` and 98.6 MB `.tar.zst` after, with stripping (so about 4 MB
more per archive with the default).

## How a release is made

1. The sources are folders of this repo: `paseo/` (the Paseo fork: daemon and app),
   `plugins/bots/`, `optchat/`, `addons/paseo-apns/`. A change to any of them is a normal commit
   here; upstream Paseo and pi-optchat come in with `git subtree pull` (docs/upstream.md).
   `build/sources.json` pins only what comes from outside (Node, pi, herdr with checksums).
2. `build/preflight-release.sh` runs, locally and on the exact tree to be pushed,
   the workflow's tests, a full `ci-build.sh linux-x64` under a 7 GB cap, the workflow rules and
   actionlint.
   Then, on a computer with Claude Code installed and signed in (or a bot proxy) and herdr running, the live
   Claude Code bot smoke test: `cd plugins/bots && npm run smoke:cc` (`scripts/cc-smoke.ts`; a throwaway bot in
   its own herdr workspace on Haiku, about US$0.01; reply, tool, Stop, image, restart guard, compaction). Every
   check must say PASS; it is not part of `npm test` because it spends real tokens.
3. `build/publish-public.sh` (dry run by default) builds the one-commit public tree, checks it
   (`build/public-check.mjs`, `build/private-guard.sh`, gitleaks) and, with `--for-real`, pushes
   `main` (one commit, every folder); with `TAG=v<semver>-rc.<n>` it also pushes that candidate tag. The
   candidate must be `v` plus `version` in `lib/product.json`, plus `-rc.<n>` (the release workflow checks it; the install shows it in
   `MANIFEST.json` and `dinobot doctor`). The tag also needs its short release notes,
   `release-notes/v<version>.md` (`### New` / `### Fixed`, one plain line per item): they become
   the GitHub release body, followed by a link to the full CHANGELOG.md (`build/release-notes.sh`).
   Without them the release workflow stops in its first job.
4. The candidate tag `v<version>-rc.<n>` starts `.github/workflows/release.yml` (draft first, RO1:
   the version tag itself is never pushed; nothing triggers on it): tests, builds linux-x64 and linux-arm64, then
   darwin-arm64 (macOS minutes count 10x, so only after Linux passed), each on its own runner from
   the tagged commit's folders (`build/ci-build.sh`); adds the compressed cosign binaries
   (`build/cosign-assets.sh`); signs every file keyless with `cosign sign-blob` (only the release
   job has `id-token: write`), re-verifies each with `lib/sigstore-verify.mjs` as clients do,
   checks that each tarball's `node/bin/node` and verifier files match `install.sh`'s pins, and
   creates a DRAFT GitHub Release for `v<version>` targeting the built commit (a draft has no git tag
   yet, is not public and is not `releases/latest`; an earlier candidate's draft is replaced).
   The release script then checks the draft's assets and publishes it
   (`gh release edit v<version> --draft=false --latest`), which creates the tag `v<version>`. So a
   version tag never exists without its Release; a failed run leaves only the candidate tag, and the
   next try is `-rc.<n+1>` (infrastructure: `gh run rerun <id> --failed` on the same candidate).
   Signatures name the candidate tag (`release.yml@refs/tags/v<version>-rc.<n>`), which the client
   identity check (`lib/signing.json` `tagPattern`, a prefix) accepts.
   The `desktop` job builds the desktop app in the same run (below).

Credit guards: no tag while a release run is going; every workflow is tag-only and cancels an
older run of the same tag.

## The desktop app (basic)

Every release also carries the desktop app, built by the `desktop` job with
`build/ci-desktop.sh` from the same commit's `paseo/` (public flavour: DinoBot name,
`dinobot://` links, no built-in daemon, no update feed; it is a client for a DinoBot host):

- `DinoBot-<version>-arm64.dmg` (macOS, Apple silicon). Signed ad hoc, not with an Apple
  Developer ID, and not notarised: the first open is right-click > Open (macOS 15 and later:
  System Settings > Privacy & Security > Open Anyway).
- `DinoBot-x86_64.AppImage` (Linux x64). The name has no version on purpose (a stable path for
  shortcuts); the version is in the app's About page.

`<version>` is the release, `lib/product.json` (the same as the tag), also shown in the app's About
panel. The iPhone app's version is separate (`paseo/packages/app/dinobot-version.js`): TestFlight
raises its build number, not its version. Each file has a `.sha256`,
is listed in `SHA256SUMS` and has a `.sigstore.json` like the tarballs. `install.sh` and
`dinobot update` do not touch them; updating the app means downloading it again.

Cost: the job runs only after test and both Linux tarball builds have passed. Measured locally,
the build takes 7 to 9 minutes on a Linux PC; on GitHub's small private-repo runners expect roughly
15 Linux and 15 macOS minutes, about 165 billed minutes per release at the 10x macOS rate (the
tarball jobs are about 105).

Fallback, if the job is ever removed or too slow: build by hand on a Mac and a Linux PC
(`build/ci-desktop.sh darwin-arm64|linux-x64 <dir holding paseo/ at the pinned commit>`), then
attach both files and their checksums to the already published release:

```sh
sha256sum DinoBot-*.dmg DinoBot-*.AppImage   # compare with the .sha256 files ci-desktop.sh wrote
gh release upload vX.Y.Z --repo omcdowell/dino-bot DinoBot-*.dmg DinoBot-*.dmg.sha256 \
  DinoBot-*.AppImage DinoBot-*.AppImage.sha256
```

Hand-uploaded files have checksums but no signature (keyless signing needs the release workflow).

## Licences in the tarball

LICENSE (Apache-2.0) and NOTICE; THIRD_PARTY_NOTICES.txt (every npm package; the build stops on a
missing, UNKNOWN or proprietary licence), node/LICENSE, daemon/LICENSE + NOTICE, pi/LICENSE,
herdr/LICENSE + NOTICE (crate list: `build/herdr-crates.mjs`), licences/libheif-NOTICE (LGPL-3.0),
the ONNX Runtime notice when sherpa-onnx is in, and the licence folders packages carry. The build
also stops when a part (node, daemon, pi, herdr, optchat, bots, apns) has no LICENSE file, and
leaves out pi's DOOM example (GPL-2.0). Regenerated on every build by `build/notices.mjs`; tests:
`node --test test/notices.test.mjs`.
