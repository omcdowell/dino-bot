import { readTextAsset } from "@/on-demand/text-asset";
import type { SupportedLocale } from "./locales";
import type { TranslationResources } from "./resources/en";
import ar from "./resources/ar.txt";
import es from "./resources/es.txt";
import fr from "./resources/fr.txt";
import ja from "./resources/ja.txt";
import ko from "./resources/ko.txt";
import ptBR from "./resources/pt-BR.txt";
import ru from "./resources/ru.txt";
import zhCN from "./resources/zh-CN.txt";

export type LazyLocale = Exclude<SupportedLocale, "en">;

/**
 * Non-English strings ship as assets and load the first time a locale is used (R6). The .txt files
 * are generated from the .ts sources by scripts/build-locale-assets.mjs.
 */
const LOCALE_ASSETS: Record<LazyLocale, number> = {
  ar,
  es,
  fr,
  ja,
  ko,
  "pt-BR": ptBR,
  ru,
  "zh-CN": zhCN,
};

export function isLazyLocale(locale: string): locale is LazyLocale {
  return Object.hasOwn(LOCALE_ASSETS, locale);
}

export async function loadLocaleStrings(locale: LazyLocale): Promise<TranslationResources> {
  return JSON.parse(await readTextAsset(LOCALE_ASSETS[locale])) as TranslationResources;
}
