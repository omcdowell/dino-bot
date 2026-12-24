import { defineConfig, configDefaults } from "vitest/config";
import { playwright } from "@vitest/browser-playwright";
import path from "path";
import fs from "fs";

const appNodeModules = path.resolve(__dirname, "node_modules");
const rootNodeModules = path.resolve(__dirname, "../../node_modules");
const resolvePackageEntry = (packageName: string) => {
  const appPackagePath = path.resolve(appNodeModules, packageName);
  return fs.existsSync(appPackagePath)
    ? appPackagePath
    : path.resolve(rootNodeModules, packageName);
};

// On-demand data assets (metro.config.cjs): Metro turns an import into an asset id; here a test reads
// the file itself (`?raw`) or mocks src/on-demand/text-asset.
const onDemandAssetIds = {
  name: "on-demand-asset-ids",
  enforce: "pre" as const,
  load(id: string) {
    return /\.(txt|html)$/.test(id) ? "export default 0;" : null;
  },
};

// The app imports Lucide icons one by one (R6: lucide-react-native/icons/<file>). Tests keep
// seeing them as named exports of the root module, so test-stubs/lucide-react-native.ts and each
// test's vi.mock("lucide-react-native") still apply. The import name is the root export name.
const lucideIconImport = /^import (\w+) from "lucide-react-native\/icons\/[a-z0-9-]+";$/gm;
const lucideIconsAsRootExports = {
  name: "lucide-icons-as-root-exports",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    if (id.includes("/node_modules/") || !code.includes("lucide-react-native/icons/")) return null;
    return code.replace(lucideIconImport, 'import { $1 } from "lucide-react-native";');
  },
};

export default defineConfig({
  plugins: [onDemandAssetIds, lucideIconsAsRootExports],
  test: {
    environment: "node",
    exclude: [...configDefaults.exclude, "e2e/**"],
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          environment: "node",
          include: [
            "src/**/*.{test,spec}.{ts,tsx}",
            "native-release-version.test.ts",
            "plugins/*.test.ts",
          ],
          setupFiles: [path.resolve(__dirname, "vitest.setup.ts")],
          // One module graph per worker instead of a fresh one per file: the suite spent most of
          // its time re-importing the same modules (183.8 s isolated vs 65.9 s shared, 4 forks).
          // vitest.setup.ts gives each file fresh source modules and the worker's starting globals.
          isolate: false,
          maxWorkers: 4,
          exclude: [...configDefaults.exclude, "e2e/**", "src/**/*.browser.{test,spec}.{ts,tsx}"],
        },
      },
      {
        extends: true,
        // The real sheet library, for every test here: a browser can run it. A project's aliases
        // come before the shared ones below, so this wins over the stub, which `unit` keeps.
        resolve: {
          alias: [
            {
              find: /^@gorhom\/bottom-sheet$/,
              replacement: path.join(
                resolvePackageEntry("@gorhom/bottom-sheet"),
                "lib/module/index.js",
              ),
            },
          ],
        },
        test: {
          name: "browser",
          fileParallelism: false,
          include: ["src/**/*.browser.{test,spec}.{ts,tsx}"],
          browser: {
            enabled: true,
            provider: playwright(),
            headless: true,
            connectTimeout: 180_000,
            instances: [{ browser: "chromium" }],
            screenshotDirectory: ".vitest-screenshots",
          },
          globalSetup: path.resolve(__dirname, "src/test/websocket-global-setup.ts"),
        },
      },
    ],
    /**
     * Expo pulls in native tooling (xcode, etc.) that executes files relying on `process.send`.
     * Vitest's default worker pool uses worker_threads, which intentionally stub that API and
     * immediately throw `Unexpected call to process.send`. Running the suite in forked processes
     * keeps `process.send` intact so the app tests can boot before hitting the intentional failures.
     */
    pool: "forks",
    maxWorkers: 2,
    server: {
      deps: {
        fallbackCJS: true,
        inline: [
          "zustand",
          "@tanstack/react-query",
          "react-native-web",
          "react-native-gesture-handler",
          "react-native-keyboard-controller",
          // Its CJS build requires the real (Flow) react-native; inlined, the alias applies.
          "@floating-ui/react-native",
          // For `unit`: test-stubs/gorhom-bottom-sheet.ts takes the real constants, which import
          // react-native.
          "@gorhom/bottom-sheet",
        ],
      },
    },
  },
  // Reanimated and gesture-handler pick platform files by extension
  // (e.g. `GestureHandlerRootView.web.js`). Vite's optimizer does not apply `resolve.extensions`,
  // so it scans the native files and dies on imports react-native-web has no answer for.
  // Unbundled, the same imports go through the resolver below and land on the web files.
  optimizeDeps: {
    // Bundle the CJS dependencies of the excluded gesture-handler package for the browser.
    include: [
      "react/jsx-runtime",
      // tracks-panel.browser.test.tsx compiles to it; found late, the optimizer reloads mid-run.
      "react/jsx-dev-runtime",
      "react-native-gesture-handler > hoist-non-react-statics",
      "react-native-gesture-handler > invariant",
    ],
    exclude: [
      // Its package entry is the native requireNativeModule.ts; unbundled, the resolver below
      // picks requireNativeModule.web.ts (the optimizer ignores resolve.extensions).
      "expo-modules-core",
      // `browser` loads its web build, which needs the aliases and platform files below, as the
      // packages after it do; found late, the optimizer would also reload mid-run.
      "@gorhom/bottom-sheet",
      "react-native-reanimated",
      "react-native-gesture-handler",
      "react-native-keyboard-controller",
    ],
  },
  // Expo's tsconfig sets jsx "react-native", so esbuild would emit classic React.createElement
  // calls; module-level JSX (icons built at import) then throws "React is not defined".
  esbuild: { jsx: "automatic" },
  // The globals a React Native bundler defines, which esbuild is no longer there to supply for
  // the package excluded above.
  define: {
    "process.env.JEST_WORKER_ID": "undefined",
    __DEV__: "false",
    global: "globalThis",
  },
  resolve: {
    extensions: [
      ".web.mjs",
      ".web.js",
      ".web.mts",
      ".web.ts",
      ".web.jsx",
      ".web.tsx",
      ".mjs",
      ".js",
      ".mts",
      ".ts",
      ".jsx",
      ".tsx",
      ".json",
    ],
    alias: [
      {
        find: /^lucide-react-native\/context$/,
        replacement: path.join(resolvePackageEntry("lucide-react-native"), "dist/esm/context.mjs"),
      },
      {
        find: /^@getpaseo\/relay\/e2ee$/,
        replacement: path.resolve(__dirname, "../relay/src/e2ee.ts"),
      },
      {
        find: /^@getpaseo\/relay$/,
        replacement: path.resolve(__dirname, "../relay/src/index.ts"),
      },
      { find: "@", replacement: path.resolve(__dirname, "src") },
      // Keep keyboard-controller's imports in Vite so native aliases and platform extensions apply.
      {
        find: /^react-native-keyboard-controller$/,
        replacement: path.resolve(
          resolvePackageEntry("react-native-keyboard-controller"),
          "lib/module/index.js",
        ),
      },
      // Same for floating-ui's React Native build: its CJS entry requires the real (Flow)
      // react-native, which Node cannot parse.
      {
        find: /^@floating-ui\/react-native$/,
        replacement: path.resolve(
          resolvePackageEntry("@floating-ui/react-native"),
          "dist/floating-ui.react-native.esm.js",
        ),
      },
      // The CJS entry bypasses Vite's React Native alias and web-extension resolution.
      {
        find: /^react-native-gesture-handler$/,
        replacement: path.resolve(
          rootNodeModules,
          "react-native-gesture-handler/lib/module/index.js",
        ),
      },
      // Must precede the `react-native` alias: a string `find` matches by prefix, so this subpath
      // would otherwise resolve inside a react-native-web *file* and break the dependency scan.
      // Reanimated only imports it on the native path, which no test takes.
      {
        find: /^react-native\/Libraries\/Renderer\/shims\/ReactFabric$/,
        replacement: path.resolve(__dirname, "test-stubs/react-native-fabric-shim.ts"),
      },
      // Point to the ESM build so Vite can transform its imports and apply the
      // react alias below (the CJS build uses require('react') which bypasses
      // Vite alias resolution).
      {
        find: "react-native",
        replacement: path.resolve(rootNodeModules, "react-native-web/dist/index.js"),
      },
      { find: "react", replacement: resolvePackageEntry("react") },
      {
        find: "react-dom",
        replacement: resolvePackageEntry("react-dom"),
      },
      {
        find: /^react-native-unistyles$/,
        replacement: path.resolve(__dirname, "test-stubs/react-native-unistyles.ts"),
      },
      {
        find: /^react-native-svg$/,
        replacement: path.resolve(__dirname, "test-stubs/react-native-svg.ts"),
      },
      // Both ship untranspiled Flow and fail to parse on import, which takes out any test that
      // mounts a menu surface.
      {
        find: /^react-native-safe-area-context$/,
        replacement: path.resolve(__dirname, "test-stubs/react-native-safe-area-context.ts"),
      },
      {
        find: /^@gorhom\/bottom-sheet$/,
        replacement: path.resolve(__dirname, "test-stubs/gorhom-bottom-sheet.ts"),
      },
      {
        find: /^react-native-reanimated\/scripts\/validate-worklets-version$/,
        replacement: path.resolve(__dirname, "test-stubs/reanimated-validate-worklets-version.ts"),
      },
      {
        find: /^expo-linking$/,
        replacement: path.resolve(__dirname, "test-stubs/expo-linking.ts"),
      },
      // No Node implementation: every call on the real module rejects, so a test
      // touching a persisted store drowns in unhandled rejections.
      {
        find: /^@react-native-async-storage\/async-storage$/,
        replacement: path.resolve(__dirname, "test-stubs/async-storage.ts"),
      },
      {
        find: /^lucide-react-native$/,
        replacement: path.resolve(__dirname, "test-stubs/lucide-react-native.ts"),
      },
    ],
  },
});
