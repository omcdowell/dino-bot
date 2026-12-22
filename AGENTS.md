# DinoBot

Installer, setup wizard and `dinobot` command for a phone-controlled coding-agent host, plus the
Paseo fork it runs. How it fits together: [docs/how-it-works.md](docs/how-it-works.md). Build and
test: [docs/development.md](docs/development.md). Releases: [docs/releases.md](docs/releases.md).

## Layout

- `install.sh`    the one-line installer (download, checksum, signature, unpack, wizard)
- `lib/`          the wizard and `dinobot` command: plain ESM `.mjs`, no build step
- `test/`         root `node --test` suites (`*.test.mjs`); `e2e-*.sh`, `run-mac-e2e.sh` are manual
- `build/`        tarball build, CI scripts, signing, notices, leak guards, publish
- `plugins/bots/`, `optchat/`, `addons/paseo-apns/`   own `package.json` and tests
- `paseo/`        the Paseo fork (git subtree). It has its own [AGENTS.md](paseo/AGENTS.md): follow
                  it inside `paseo/`. Upstream pulls: [docs/upstream.md](docs/upstream.md); no reformatting.

## Toolchain

Node is pinned in `build/sources.json` (`node`). `.nvmrc` and `package.json` `engines` are copies;
`test/toolchain.test.mjs` fails if they drift, so change `build/sources.json` first.
The root has no dependencies: `npm test` works on a fresh clone with no `npm install`.

## Commands

```sh
npm test                                   # root suite = node --test test/*.test.mjs (~25 s)
node --test test/release.test.mjs          # one file
node --test --test-name-pattern "rich look" test/tui-install.test.mjs   # matching tests only
(cd optchat && CI=true ../build/pnpm.sh install --frozen-lockfile && npm test)
(cd paseo && CI=true ../build/pnpm.sh install --frozen-lockfile && npm run build:server-deps)   # once: the SDK the bots plugin links
(cd plugins/bots && ../../build/pnpm.sh install --frozen-lockfile && npm test && npm run typecheck)
```

Installs use pnpm (`pnpm-lock.yaml` in `paseo/`, `optchat/`, `plugins/bots/`, `addons/paseo-apns/`;
`build/pnpm.sh` runs the version pinned in `paseo/package.json` `packageManager`, through npm when
it is not on PATH). Every checkout's `node_modules` are hard links into the one pnpm store, so
worktrees cost little disk. The layout is npm's flat one (`node-linker=hoisted` in each `.npmrc`:
Expo, Metro and Electron need it); `npm run` and `npm pack` work as before. Add or change a
dependency with `pnpm add`/`pnpm install` in that folder, never `npm install` (it would write a
`package-lock.json`). `build/sigstore/` stays on npm (`npm ci`; see `build/vendor-sigstore.sh`).

The release workflow (`.github/workflows/release.yml`) runs the same `npm test`, on `v*-rc.*` candidate tags only
(no push or PR runs: Actions minutes; `build/workflow-check.py` enforces it). Do not run
`test/run-mac-e2e.sh`, `build/publish-public.sh` or `build/preflight-release.sh` unless asked.

## Rules

- Tests write only under `./.test-tmp-<name>/` in the repo (gitignored), never `/tmp` or the real
  HOME. Each test file gets its own folder: a shared one is removed by whichever file ends first.
- No fixed sleeps in tests: wait for a definite marker (a line of output, a file, an exit).
- The repo is published: no private host names, tailnet addresses (100.64.0.0/10 outside the
  documentation test blocks), personal email addresses or home paths anywhere in the tree.
  `test/public-tree.test.mjs` checks it (`build/public-check.mjs`).
- A release (candidate tag `v<x.y.z>-rc.<n>`, draft Release `v<x.y.z>`) needs `release-notes/v<x.y.z>.md` (12 lines at most) and the same
  `version` in `lib/product.json`.
- Product names live in `lib/product.json`; `install.sh` carries stamped copies
  (`test/wave2.test.mjs` fails on drift).
