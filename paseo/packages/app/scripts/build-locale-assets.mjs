// Writes src/i18n/resources/<locale>.txt: each non-English locale as JSON. The app loads one on
// demand (R6, src/i18n/locale-source.ts), so the JS bundle only carries English. The TypeScript
// files stay the source; src/i18n/locale-assets.test.ts fails if a .txt drifts from them.
// Run after editing a locale: npm run build:locales --workspace=@getpaseo/app
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { require as tsRequire } from "tsx/cjs/api";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const resources = path.join(appRoot, "src/i18n/resources");

const LAZY_LOCALES = {
  ar: "ar",
  es: "es",
  fr: "fr",
  ja: "ja",
  ko: "ko",
  "pt-BR": "ptBR",
  ru: "ru",
  "zh-CN": "zhCN",
};

for (const [locale, exportName] of Object.entries(LAZY_LOCALES)) {
  const module = tsRequire(path.join(resources, `${locale}.ts`), import.meta.url);
  const strings = module[exportName];
  if (!strings) throw new Error(`${locale}.ts does not export ${exportName}`);
  const output = path.join(resources, `${locale}.txt`);
  fs.writeFileSync(output, `${JSON.stringify(strings)}\n`);
  console.log(`Wrote ${path.relative(appRoot, output)} (${fs.statSync(output).size} bytes)`);
}
