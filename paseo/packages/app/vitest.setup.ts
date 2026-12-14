// @ts-nocheck
import { vi } from "vitest";
import React from "react";

const globalWithTestShims = globalThis as typeof globalThis & Record<string, unknown>;

// Workers run many files in one module graph (isolate: false in vitest.config.ts). A file that
// stubs a global (a fake `document`, `confirm`, `window`) and leaves it behind must not change what
// the next file sees, so every file starts from the globals the worker had before its first file:
// globals added since are removed and changed ones are put back. Vitest's own (`__vitest…`) are
// left alone; it sets those per file.
const baselineKey = Symbol.for("paseo.vitest.globalBaseline");
type Baseline = Map<PropertyKey, PropertyDescriptor>;
const ownGlobals = (): Baseline =>
  new Map(
    Reflect.ownKeys(globalThis)
      .filter((key) => typeof key !== "string" || !key.startsWith("__vitest"))
      .map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)!]),
  );
const sameDescriptor = (a: PropertyDescriptor, b: PropertyDescriptor) =>
  a.value === b.value && a.get === b.get && a.set === b.set;
const baseline = globalWithTestShims[baselineKey] as Baseline | undefined;
if (!baseline) {
  Object.defineProperty(globalThis, baselineKey, { value: ownGlobals() });
} else {
  // Same for modules: a file's vi.mock must reach every module it imports, including ones an
  // earlier file already loaded against the real module or its own mock. Only the source graph is
  // dropped; external node_modules (most of the import cost) stay loaded.
  vi.resetModules();
  for (const [key, now] of ownGlobals()) {
    const before = baseline.get(key);
    if (key === baselineKey || (before && sameDescriptor(before, now))) continue;
    if (!now.configurable) continue;
    if (before) Object.defineProperty(globalThis, key, before);
    else delete (globalThis as Record<PropertyKey, unknown>)[key];
  }
}

globalWithTestShims.__DEV__ = false;

// JSDOM has no CSS media-query engine. Give native-web libraries the browser API
// with no active preferences; responsive behavior is exercised in Chromium.
if (typeof window !== "undefined" && typeof window.matchMedia !== "function") {
  window.matchMedia = (media: string) =>
    Object.assign(new window.EventTarget(), {
      media,
      matches: false,
      onchange: null,
      addListener(listener: EventListener) {
        this.addEventListener("change", listener);
      },
      removeListener(listener: EventListener) {
        this.removeEventListener("change", listener);
      },
    });
}

if (typeof globalThis.self === "undefined") {
  globalWithTestShims.self = globalThis;
}

if (typeof globalThis.expo === "undefined") {
  class ExpoEventEmitter {
    addListener() {
      return {
        remove() {},
      };
    }
    removeListener() {}
    removeAllListeners() {}
    emit() {}
    listenerCount() {
      return 0;
    }
  }

  class ExpoSharedObject extends ExpoEventEmitter {}
  class ExpoSharedRef extends ExpoSharedObject {}
  class ExpoNativeModule extends ExpoEventEmitter {}

  globalWithTestShims.expo = {
    EventEmitter: ExpoEventEmitter,
    SharedObject: ExpoSharedObject,
    SharedRef: ExpoSharedRef,
    NativeModule: ExpoNativeModule,
    modules: {},
  };
}

if (typeof globalThis.requestAnimationFrame !== "function") {
  globalThis.requestAnimationFrame = (callback: FrameRequestCallback) =>
    setTimeout(() => callback(Date.now()), 0) as unknown as number;
}

if (typeof globalThis.cancelAnimationFrame !== "function") {
  globalThis.cancelAnimationFrame = (handle: number) => {
    clearTimeout(handle);
  };
}

// The unistyles test double lives in test-stubs/react-native-unistyles.ts and
// reaches every vitest project through the resolve.alias in vitest.config.ts —
// no vi.mock here, so there is a single copy of the fixture theme.

// react-native-svg and expo-linking test doubles live in test-stubs/ and reach
// every vitest project through the resolve.alias in vitest.config.ts, same as
// react-native-unistyles and lucide-react-native.

const RouterPassthrough = ({ children }: { children?: React.ReactNode }) => children;

vi.mock("expo-router", () => ({
  Redirect: () => null,
  Stack: Object.assign(RouterPassthrough, {
    Screen: () => null,
    Protected: RouterPassthrough,
  }),
  router: {
    back: vi.fn(),
    canGoBack: vi.fn(() => false),
    navigate: vi.fn(),
    push: vi.fn(),
    replace: vi.fn(),
    setParams: vi.fn(),
  },
  useGlobalSearchParams: vi.fn(() => ({})),
  useLocalSearchParams: vi.fn(() => ({})),
  usePathname: vi.fn(() => "/"),
  useRootNavigationState: vi.fn(() => ({ key: "root" })),
  useRouter: vi.fn(() => ({
    back: vi.fn(),
    canGoBack: vi.fn(() => false),
    navigate: vi.fn(),
    push: vi.fn(),
    replace: vi.fn(),
    setParams: vi.fn(),
  })),
}));

// Non-English strings load from Metro assets in the app (src/i18n/locale-source.ts); tests read
// the TypeScript sources the assets are generated from.
vi.mock("@/i18n/locale-source", async () => {
  const exportNames = {
    ar: "ar",
    es: "es",
    fr: "fr",
    ja: "ja",
    ko: "ko",
    "pt-BR": "ptBR",
    ru: "ru",
    "zh-CN": "zhCN",
  };
  return {
    isLazyLocale: (locale) => Object.hasOwn(exportNames, locale),
    loadLocaleStrings: async (locale) =>
      (await import(`./src/i18n/resources/${locale}.ts`))[exportNames[locale]],
  };
});
