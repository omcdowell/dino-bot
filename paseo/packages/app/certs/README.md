# certs

`ota-certificate.pem`: the public code-signing certificate for over-the-air JS updates (R18,
`ota-config.js`). A build with `PASEO_OTA_CERT` pointing here (the TestFlight builds, from build 24:
`scripts/ios-testflight/common.zsh`) accepts only update manifests signed with its private key.

The private key is not in this repo and never goes near a build, the daemon or a phone: it stays on
the machine that publishes updates (`scripts/ota-preview.sh --key`, which exports, signs with
`scripts/ota-publish.mjs` and writes into a daemon's `ota/` folder). CN "DinoBot preview updates",
RSA, key id `main` (`OTA_KEY_ID`), valid until 2036.

A new key means a new certificate here AND a new app build: the certificate is built into the app.
