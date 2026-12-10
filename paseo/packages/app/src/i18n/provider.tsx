import * as Localization from "expo-localization";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { I18nextProvider } from "react-i18next";
import { isWeb } from "@/constants/platform";
import { useAppSettings } from "@/hooks/use-settings";
import { i18n } from "./i18next";
import { resolveSupportedLocale } from "./locales";
import { ensureI18nLanguageForRender } from "./sync-language";

interface I18nProviderProps {
  children: ReactNode;
}

function getSystemLocales(): string[] {
  if (isWeb && typeof navigator !== "undefined" && navigator.languages.length > 0) {
    return [...navigator.languages];
  }

  return Localization.getLocales().map((locale) => locale.languageTag);
}

export function I18nProvider({ children }: I18nProviderProps) {
  const { settings } = useAppSettings();
  const systemLocales = useMemo(() => getSystemLocales(), []);
  const locale = resolveSupportedLocale(settings.language, systemLocales);

  ensureI18nLanguageForRender(locale, i18n);
  const started = useStartedInLocale(locale);
  if (!started) return null;

  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}

/**
 * False until the first locale's strings are in. A non-English locale loads from its asset (R6), so
 * the first frame waits a moment instead of flashing English. Later switches keep the current
 * language on screen until the new one is ready.
 */
function useStartedInLocale(locale: string): boolean {
  const [started, setStarted] = useState(() => i18n.language === locale);
  useEffect(() => {
    if (started) return;
    function onLanguageChanged() {
      setStarted(true);
    }
    i18n.on("languageChanged", onLanguageChanged);
    if (i18n.language === locale) setStarted(true);
    return () => i18n.off("languageChanged", onLanguageChanged);
  }, [started, locale]);
  return started;
}
