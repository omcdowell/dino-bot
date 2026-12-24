// own-address.mjs <daemon.env>: prints "own" when PASEO_HOST is the address of the daemon that file belongs
// to, nothing when it is another one's (so a failure counts as another one's). The `paseo` wrapper asks (lib/config.mjs paseoTarget), only when PASEO_HOST is set.
import { lookup } from "node:dns/promises";
import { readFileSync, realpathSync } from "node:fs";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { pathToFileURL } from "node:url";

/** "host:port", "tcp://host:port?..." or a port alone (the CLI's normalizeDaemonHost); null for sockets, ssh and pairing links. */
function hostPort(address) {
  const a = address.trim();
  if (/^\d+$/.test(a)) return { host: "127.0.0.1", port: a };
  const m = /^(?:tcp:\/\/)?(?:\[([^\]]+)\]|([^:/?#@[\]]+)):(\d+)(?:\/?(?:\?.*)?)$/.exec(a);
  return m && { host: (m[1] ?? m[2]).toLowerCase(), port: m[3] };
}
const loopback = (ip) => ip === "::1" || ip.startsWith("127.");

/**
 * This install's: its port, on this computer (loopback) or on an address in daemon.env (PASEO_LISTEN and
 * the tailnet address in the pairing code). A name is what it resolves to, so the tailnet name counts too.
 */
export async function isOwnAddress(address, { listen = "", endpoints = "" }, resolve = (host) => lookup(host, { all: true })) {
  const asked = hostPort(address);
  const own = hostPort(listen);
  if (!asked || !own || asked.port !== own.port) return false;
  const ips = new Set([own.host, ...endpoints.split(",").map(hostPort).filter((e) => e?.port === own.port).map((e) => e.host)]);
  if (ips.has("0.0.0.0") || ips.has("::")) for (const i of Object.values(networkInterfaces()).flat()) ips.add(i.address);
  const mine = (ip) => loopback(ip) || ips.has(ip);
  if (asked.host === "localhost" || mine(asked.host)) return true;
  if (isIP(asked.host)) return false;
  const found = await resolve(asked.host).catch(() => []);
  return found.length > 0 && found.every((f) => mine(f.address));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  let env = "";
  try {
    env = readFileSync(process.argv[2], "utf8");
  } catch {}
  const value = (key) => new RegExp(`^${key}=(.*)$`, "m").exec(env)?.[1];
  const own = await isOwnAddress(process.env.PASEO_HOST ?? "", { listen: value("PASEO_LISTEN"), endpoints: value("PASEO_DIRECT_ENDPOINTS") });
  if (own) console.log("own");
}
