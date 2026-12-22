# iOS TestFlight build

The public DinoBot iPhone app, built on the Mac from one commit, signed for distribution and sent
to TestFlight. The version and build number come from `packages/app/dinobot-version.js`: raise
`DINOBOT_IOS_BUILD` on `next` first (App Store Connect needs a higher number for every upload).

| script                          | where      | what                                                                                           |
| ------------------------------- | ---------- | ---------------------------------------------------------------------------------------------- |
| `send-source.sh <ref>`          | Linux host | `git archive` of the ref to `$DINOBOT_TF_HOME/build-<N>/src` on the Mac                        |
| `lock.sh take\|release\|status` | Mac        | the shared build lock (`.paseo-build.lock`), held by a sleep process                           |
| `prep.sh`                       | Mac        | pnpm install, app deps, tsgo, one vitest file, resolved config, prebuild, pod install, checks  |
| `sign.sh`                       | Mac        | temp keychain, profiles, manual signing, Release archive, app-store-connect export, IPA checks |
| `upload.sh [--validate-only]`   | Mac        | altool validate and upload, signed in with the App Store Connect API key                       |
| `asc.mjs`                       | Mac        | App Store Connect: find the build, encryption, groups, What to Test, beta review               |
| `bg.sh`                         | Mac        | runs `sign.sh` (two secret lines on its stdin) or `upload.sh` (no stdin) under nohup           |

The Mac scripts run from the checkout they build (`<run>/src/paseo/scripts/ios-testflight/`); logs
go to `<run>/logs`, the archive and IPA to `<run>/out`.

## The Mac

- Xcode 27 at `/Applications/Xcode.app` (or `DEVELOPER_DIR`); the scripts refuse any other Xcode
  and never run `xcode-select`.
- On mains power: `env.sh`'s charger guard and `pmset` stop a build on battery (exit 75).
- `~/Code/paseo-sim/env.sh` holds this machine's values (never in git):

  | variable                       | value                                                                            |
  | ------------------------------ | -------------------------------------------------------------------------------- |
  | `DINOBOT_TF_HOME`              | folder for the profiles, avatars and runs                                        |
  | `DINOBOT_TF_TEAM_ID`           | the Apple developer team                                                         |
  | `DINOBOT_TF_BUNDLE_ID`         | the app's App ID (the widget is `<id>.LiveActivity`, the app group `group.<id>`) |
  | `DINOBOT_TF_EAS_PROJECT_ID`    | the EAS project that mints the Expo push tokens                                  |
  | `DINOBOT_TF_ASC_APP_ID`        | the app's App Store Connect id (`asc.mjs`)                                       |
  | `DINOBOT_TF_INTERNAL_GROUP`    | name of the internal TestFlight group (`asc.mjs internal`)                       |
  | `DINOBOT_TF_EXTERNAL_GROUP_ID` | id of the external TestFlight group (`asc.mjs external`)                         |

- In `$DINOBOT_TF_HOME`: `<bundle id>.mobileprovision` and `<bundle id>.LiveActivity.mobileprovision`
  (App Store profiles with the app group), and `avatars-96/*.png` (built into the widget).
- `~/.config/codesigning/config.json`: the App Store Connect API key (`key_id`, `issuer_id`,
  `p8_path`), used by `asc.mjs` and by `upload.sh` to sign in to altool. No Apple ID or password.

## Run a build

```sh
# Linux host, in the repo:
paseo/scripts/ios-testflight/send-source.sh origin/next        # prints the run folder, <run>
S=<run>/src/paseo/scripts/ios-testflight
ssh mac "zsh $S/lock.sh take"
ssh mac "zsh $S/prep.sh"                                        # ~10 min; ends "== done ok"
ssh mac "zsh $S/bg.sh $S/sign.sh <run>/logs/sign.out" < <p12 password + base64 p12, two lines>
ssh mac "tail -f <run>/logs/sign.out"                           # ~5 min; ends "== done ok"
ssh mac "zsh $S/lock.sh release"
ssh mac "zsh $S/bg.sh $S/upload.sh <run>/logs/upload.out" < /dev/null
ssh mac "cd $S && source ~/Code/paseo-sim/env.sh && node asc.mjs find"   # wait for VALID
ssh mac "cd $S && source ~/Code/paseo-sim/env.sh && node asc.mjs comply <id> && node asc.mjs internal <id> && node asc.mjs external <id> <what-to-test.txt> && node asc.mjs read <id>"
```

Secrets reach the scripts only on stdin. `sign.sh` imports the p12 into a temporary keychain and
removes it, the profile copies and its temp files on exit, pass or fail. Release the lock as soon
as `sign.sh` ends: the upload does not need it. `upload.sh` reads no secrets: altool signs in with
the API key from `config.json` (`upload.sh --validate-only` checks the sign-in and the IPA without
uploading).

A failed step prints `== done FAIL <why>`; fix and re-run that step (`SKIP_INSTALL=1 prep.sh` keeps
node_modules). Pods below the app's minimum iOS are raised at pod install by
`packages/app/plugins/with-ios-pods-min-target.js`; `sign.sh` fails if any is left below it.
