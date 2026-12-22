// Child process of pi-follow.mjs: which of the user's own pi packages register model providers.
// pi itself is asked: its package manager resolves the user's `packages` (nothing is installed:
// a missing package is skipped), then only those packages' extensions are loaded, the way pi loads
// them, and the providers they register are printed. The user's pi dir is only read; extensions run
// with PI_CODING_AGENT_DIR set to a scratch dir by the caller, so their own files land there.
//
//   PI_CODING_AGENT_DIR=<scratch dir> node pi-follow-probe.mjs <pi package dir> <user pi dir>
//
// Prints one JSON line: {"packages":[{source, baseDir, providers:[…]}], "errors":[...]}.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [piDir, userDir] = process.argv.slice(2);
const scratch = process.env.PI_CODING_AGENT_DIR;
const out = (o, code) => {
  process.stdout.write(`${JSON.stringify(o)}\n`);
  process.exit(code);
};
if (!piDir || !userDir || !scratch) out({ packages: [], errors: ["usage: PI_CODING_AGENT_DIR=<scratch> pi-follow-probe.mjs <pi dir> <user pi dir>"] }, 2);

try {
  const pi = await import(pathToFileURL(join(piDir, "dist", "index.js")).href);
  let settings = {};
  try {
    settings = JSON.parse(readFileSync(join(userDir, "settings.json"), "utf8"));
  } catch {}
  // In memory: nothing is ever written back to the user's settings.json.
  const settingsManager = pi.SettingsManager.inMemory(settings);
  const pm = new pi.DefaultPackageManager({ cwd: userDir, agentDir: userDir, settingsManager });
  const resolved = await pm.resolve(async () => "skip");
  const pkgOf = new Map();
  for (const r of resolved.extensions ?? []) {
    if (!r.enabled || r.metadata?.origin !== "package" || !r.metadata?.baseDir) continue;
    pkgOf.set(r.path, { source: r.metadata.source, baseDir: r.metadata.baseDir });
  }
  const loader = new pi.DefaultResourceLoader({
    cwd: scratch,
    agentDir: scratch,
    settingsManager: pi.SettingsManager.inMemory({}),
    noExtensions: true,
    additionalExtensionPaths: [...pkgOf.keys()],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  const { errors = [], runtime } = loader.getExtensions();
  const byDir = new Map();
  const regs = [
    ...(runtime?.pendingNativeProviderRegistrations ?? []).map((r) => ({ provider: r.provider?.id, extensionPath: r.extensionPath })),
    ...(runtime?.pendingProviderRegistrations ?? []).map((r) => ({ provider: r.name, extensionPath: r.extensionPath })),
  ];
  for (const r of regs) {
    const pkg = pkgOf.get(r.extensionPath);
    if (!pkg || typeof r.provider !== "string") continue;
    const entry = byDir.get(pkg.baseDir) ?? { ...pkg, providers: [] };
    if (!entry.providers.includes(r.provider)) entry.providers.push(r.provider);
    byDir.set(pkg.baseDir, entry);
  }
  out({ packages: [...byDir.values()], errors: errors.map((e) => `${e.path}: ${e.error}`) }, 0);
} catch (e) {
  out({ packages: [], errors: [String(e?.message ?? e)] }, 1);
}
