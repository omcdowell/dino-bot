// Writes src/on-demand/lucide-icons.txt: every Lucide drawing, keyed by every exported name.
// The app reads it on demand (R6) for icons named at run time (plugin and bot icons), so the JS
// bundle only carries the icons the code imports one by one. Run after upgrading lucide-react-native:
// npm run build:lucide-table --workspace=@getpaseo/app
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(appRoot, "package.json"));
const pkgRoot = path.resolve(path.dirname(require.resolve("lucide-react-native")), "../..");
const { version } = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8"));
const index = fs.readFileSync(path.join(pkgRoot, "dist/esm/lucide-react-native.mjs"), "utf8");

const names = {};
const icons = {};
const exportLine = /^export \{ ([^}]+) \} from '\.\/icons\/([a-z0-9-]+)\.mjs';$/gm;
for (const [, specifiers, file] of index.matchAll(exportLine)) {
  for (const specifier of specifiers.split(",")) {
    const name = specifier.trim().replace(/^default as /, "");
    names[name] = file;
  }
  if (icons[file]) continue;
  const source = fs.readFileSync(path.join(pkgRoot, "dist/esm/icons", `${file}.mjs`), "utf8");
  const literal = source.match(/const __iconData = (\{[\s\S]*?\n\});/);
  if (!literal) throw new Error(`lucide-react-native ${file}: icon data not found`);
  // The package's own object literal (plain data); JSON.parse cannot read unquoted keys.
  icons[file] = Function(`"use strict"; return (${literal[1]});`)().node;
}

const output = path.join(appRoot, "src/on-demand/lucide-icons.txt");
fs.writeFileSync(output, `${JSON.stringify({ version, names, icons })}\n`);
console.log(
  `Wrote ${path.relative(appRoot, output)}: ${Object.keys(icons).length} icons, ${Object.keys(names).length} names`,
);
