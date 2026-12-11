/**
 * The command as a shell would read it, every argument in full: the card never shortens it, so
 * what the user approves is exactly what sudo runs. Arguments with anything beyond a plain word
 * are single-quoted.
 */
export function formatSudoCommand(argv: readonly string[]): string {
  return argv.map(quoteArgument).join(" ");
}

const PLAIN = /^[A-Za-z0-9_@%+=:,./-]+$/;

function quoteArgument(arg: string): string {
  if (arg.length > 0 && PLAIN.test(arg)) return arg;
  return `'${arg.replaceAll("'", `'\\''`)}'`;
}
