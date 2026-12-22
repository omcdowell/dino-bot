// The model ids of the pi we ship, for the providers our defaults name: build/pi-models.json.
// test/pi-models.test.mjs checks every default model against it (the root suite has no pi installed),
// so a default can never name a model the shipped pi does not know. Run it after each pi upgrade:
//   node build/pi-models.mjs <pi-coding-agent dir>           write build/pi-models.json
//   node build/pi-models.mjs --check <pi-coding-agent dir>   exit 1 when it is not that pi's list
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PI_MODELS_FILE = join(import.meta.dirname, "pi-models.json");
export const PROVIDERS = ["anthropic", "github-copilot", "google", "openai", "openai-codex", "opencode", "openrouter"];

/** `{ pi: version, models: { provider: [ids] } }` of an installed pi-coding-agent. */
export async function piModels(piDir) {
  const dir = realpathSync(piDir);
  const { version } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const ai = createRequire(join(dir, "package.json")).resolve.paths("@earendil-works/pi-ai").map((p) => join(p, "@earendil-works", "pi-ai", "dist", "models.generated.js"));
  let list;
  for (const file of ai) {
    try {
      readFileSync(file);
    } catch {
      continue;
    }
    list = (await import(pathToFileURL(file).href)).MODELS;
    break;
  }
  if (!list) throw new Error(`no pi-ai model list next to ${dir}`);
  const models = {};
  for (const provider of PROVIDERS) models[provider] = Object.keys(list[provider] ?? {}).sort();
  return { pi: version, models };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const check = args[0] === "--check";
  if (check) args.shift();
  if (args.length !== 1) {
    console.error("usage: node build/pi-models.mjs [--check] <pi-coding-agent dir>");
    process.exit(2);
  }
  const text = JSON.stringify(await piModels(args[0]), null, 1) + "\n";
  if (!check) writeFileSync(PI_MODELS_FILE, text);
  else if (readFileSync(PI_MODELS_FILE, "utf8") !== text) {
    console.error(`build/pi-models.json is not the list of the pi in ${args[0]}; run: node build/pi-models.mjs <that dir>`);
    process.exit(1);
  }
}
