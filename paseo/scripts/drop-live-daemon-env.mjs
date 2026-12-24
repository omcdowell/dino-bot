/**
 * Import for its effect, first, in whatever starts a test daemon: forgets the variables that lead to
 * the daemon this shell runs under. A test daemon that inherits PASEO_SECRETS_DIR uses the live
 * daemon's key and tokens, whatever its PASEO_HOME.
 */
for (const name of [
  "PASEO_SECRETS_DIR",
  "PASEO_PASSWORD",
  "PASEO_LISTEN",
  "PASEO_HOME",
  "DINOBOT_HOME",
]) {
  delete process.env[name];
}
