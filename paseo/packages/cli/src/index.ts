const argv = process.argv.slice(2);

if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-v")) {
  // `paseo --version` loads only the version resolver, not the CLI.
  const { resolveCliVersion } = await import("./version.js");
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") throw error;
  });
  process.stdout.write(`${resolveCliVersion()}\n`);
} else {
  const { runCli } = await import("./run.js");
  process.exitCode = await runCli(argv, {
    nodeArgv: [process.argv[0] ?? "node", process.argv[1] ?? "paseo"],
  });
}
