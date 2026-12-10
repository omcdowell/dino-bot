import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ar } from "./resources/ar";
import { es } from "./resources/es";
import { fr } from "./resources/fr";
import { ja } from "./resources/ja";
import { ko } from "./resources/ko";
import { ptBR } from "./resources/pt-BR";
import { ru } from "./resources/ru";
import { zhCN } from "./resources/zh-CN";
import { i18n } from "./i18next";

const SOURCES = { ar, es, fr, ja, ko, "pt-BR": ptBR, ru, "zh-CN": zhCN };

describe("on-demand locale assets", () => {
  it.each(Object.entries(SOURCES))(
    "%s.txt matches its TypeScript source (run scripts/build-locale-assets.mjs)",
    (locale, source) => {
      const asset = readFileSync(join(__dirname, "resources", `${locale}.txt`), "utf8");
      expect(JSON.parse(asset)).toEqual(JSON.parse(JSON.stringify(source)));
    },
  );

  it("loads a locale when the language changes, and English stays bundled", async () => {
    expect(i18n.hasResourceBundle("en", "translation")).toBe(true);
    await i18n.changeLanguage("fr");
    expect(i18n.hasResourceBundle("fr", "translation")).toBe(true);
    expect(i18n.t("settings.general.language.options.fr")).toBe(
      fr.settings.general.language.options.fr,
    );
    await i18n.changeLanguage("en");
  });
});
