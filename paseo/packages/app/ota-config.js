/**
 * Over-the-air JS updates (R18): expo-updates settings for app.config.js.
 *
 * Off unless the build is given a code-signing certificate (PASEO_OTA_CERT, a PEM path). Off means
 * expo-updates is disabled and the bundle built into the app always runs: that is also the
 * rollback. The certificate is public; its private key never comes near the build or the daemon
 * (scripts/ota-publish.mjs signs).
 *
 * runtimeVersion names one native build: flavour plus the iOS build number (dinobot-version.js
 * DINOBOT_IOS_BUILD, raised for every TestFlight upload). An update published for "public-22" only
 * reaches build 22, so a JS update can never land on a binary with different native modules. Any
 * native change therefore needs a new build number, which a TestFlight upload needs anyway.
 *
 * The update URL here is a placeholder that is never fetched (checkAutomatically NEVER): each phone
 * talks to its own daemon, so src/ota/ota-sync.ts sets the paired daemon's URL at run time, which
 * expo-updates allows only with disableAntiBrickingMeasures.
 */
const path = require("node:path");
const { DINOBOT_IOS_BUILD } = require("./dinobot-version");

const OTA_KEY_ID = "main";

function otaRuntimeVersion(flavourId, iosBuild = DINOBOT_IOS_BUILD) {
  return `${flavourId}-${iosBuild}`;
}

function resolveOta(env, flavourId, appDir = __dirname) {
  const runtimeVersion = otaRuntimeVersion(flavourId);
  const cert = typeof env.PASEO_OTA_CERT === "string" ? env.PASEO_OTA_CERT.trim() : "";
  if (!cert) {
    return { runtimeVersion, updates: { enabled: false } };
  }
  return {
    runtimeVersion,
    updates: {
      enabled: true,
      url: "http://127.0.0.1:6767/api/ota/manifest",
      checkAutomatically: "NEVER",
      launchWaitMs: 0,
      codeSigningCertificate: path.isAbsolute(cert) ? path.relative(appDir, cert) : cert,
      codeSigningMetadata: { keyid: OTA_KEY_ID, alg: "rsa-v1_5-sha256" },
      disableAntiBrickingMeasures: true,
    },
  };
}

module.exports = { OTA_KEY_ID, otaRuntimeVersion, resolveOta };
