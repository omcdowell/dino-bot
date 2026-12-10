import { createInstance, type BackendModule, type ReadCallback, type ResourceKey } from "i18next";
import { initReactI18next } from "react-i18next";
import { observeI18nInit } from "./init";
import { debrandResources } from "./debrand";
import { isLazyLocale, loadLocaleStrings, type LazyLocale } from "./locale-source";
import { APP_DISPLAY_NAME, RELEASE_POLICY } from "@/constants/flavour";
import { en } from "./resources/en";

const i18n = createInstance();

function applyFlavour<T>(strings: T): T {
  return RELEASE_POLICY.debrand ? debrandResources(strings, APP_DISPLAY_NAME) : strings;
}

/**
 * English is bundled; every other locale is read from its asset when i18next first needs it (R6).
 * changeLanguage resolves after the strings are in, and the current language stays on screen until
 * then.
 */
const lazyLocaleBackend: BackendModule = {
  type: "backend",
  init() {},
  read(language, _namespace, callback) {
    if (!isLazyLocale(language)) {
      callback(null, {});
      return;
    }
    void readLazyLocale(language, callback);
  },
};

async function readLazyLocale(language: LazyLocale, callback: ReadCallback): Promise<void> {
  let strings: ResourceKey;
  try {
    strings = applyFlavour(await loadLocaleStrings(language)) as unknown as ResourceKey;
  } catch (error) {
    callback(error instanceof Error ? error : new Error(String(error)), null);
    return;
  }
  callback(null, strings);
}

observeI18nInit(
  i18n
    .use(lazyLocaleBackend)
    .use(initReactI18next)
    .init({
      compatibilityJSON: "v4",
      fallbackLng: "en",
      lng: "en",
      resources: { en: { translation: applyFlavour(en) } },
      partialBundledLanguages: true,
      interpolation: {
        escapeValue: false,
      },
      react: {
        useSuspense: false,
      },
    }),
);

export { i18n };
