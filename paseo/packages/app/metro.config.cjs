const { getDefaultConfig } = require("expo/metro-config");
const { resolve } = require("metro-resolver");
const path = require("path");
const { createHash } = require("node:crypto");

const projectRoot = __dirname;
const appNodeModulesRoot = path.resolve(projectRoot, "node_modules");
const appSrcRoot = path.resolve(projectRoot, "src");
const isFdroidBuild = process.env.PASEO_FDROID_BUILD === "1";
const fdroidModuleOverrides = {
  "expo-camera": path.resolve(appSrcRoot, "fdroid/expo-camera.tsx"),
  "expo-notifications": path.resolve(appSrcRoot, "fdroid/expo-notifications.ts"),
};
const customWebPlatform = (process.env.PASEO_WEB_PLATFORM ?? "")
  .trim()
  .replace(/^\./, "")
  .toLowerCase();

const config = getDefaultConfig(projectRoot);
const defaultResolveRequest = config.resolver.resolveRequest ?? resolve;

// The app config is inlined into transformed modules (expo-constants' manifest: flavour, app name,
// version), but Metro's transform cache is keyed by file contents, not by the config. A warm cache
// from a build of another flavour (PASEO_FLAVOUR=public) would hand this build that build's
// config. Keying the cache by the evaluated public config, as the bundle sees it, makes a build
// with another flavour, version or OTA setting transform afresh.
config.cacheVersion = [config.cacheVersion, resolveAppConfigCacheKey()].filter(Boolean).join(":");

function resolveAppConfigCacheKey() {
  // expo depends on @expo/config (the app does not): resolve it the way expo's own CLI does.
  const expoRoot = path.dirname(require.resolve("expo/package.json"));
  const { getConfig } = require(require.resolve("@expo/config", { paths: [expoRoot] }));
  const { exp } = getConfig(projectRoot, {
    skipSDKVersionRequirement: true,
    isPublicConfig: true,
  });
  return `app-config-${createHash("sha256").update(JSON.stringify(exp)).digest("hex")}`;
}

// Keep app exports deterministic across dev machines and CI. Metro's Watchman
// crawler behavior depends on the host Watchman build/capabilities, while the
// node crawler is the path used when Watchman is absent.
config.resolver.useWatchman = false;

const escapedAppSrcRoot = appSrcRoot
  .split(path.sep)
  .map((segment) => segment.replace(/[|\\{}()[\]^$+*?.]/g, "\\$&"))
  .join("[\\\\/]");
const pathSeparatorPattern = "[\\\\/]";

config.resolver.extraNodeModules = {
  ...config.resolver.extraNodeModules,
  react: path.join(appNodeModulesRoot, "react"),
  "react-dom": path.join(appNodeModulesRoot, "react-dom"),
  "react/jsx-runtime": path.join(appNodeModulesRoot, "react/jsx-runtime"),
  "react/jsx-dev-runtime": path.join(appNodeModulesRoot, "react/jsx-dev-runtime"),
};
// On-demand data (R6): read at run time through src/on-demand/text-asset, never bundled as code.
// html: the Mermaid runtime; txt: JSON data such as Lucide drawings and non-English strings.
config.resolver.assetExts = [...config.resolver.assetExts, "html", "txt"];
config.resolver.blockList = new RegExp(
  `(^${escapedAppSrcRoot}${pathSeparatorPattern}.*\\.(test|spec)\\.(ts|tsx)$|${pathSeparatorPattern}__tests__${pathSeparatorPattern}.*)$`,
);

function isLocalModuleImport(moduleName) {
  return (
    moduleName.startsWith("./") ||
    moduleName.startsWith("../") ||
    moduleName.startsWith("@/") ||
    path.isAbsolute(moduleName)
  );
}

function resolveWithCustomWebOverlay(context, moduleName, platform) {
  const shouldResolveCustomWebVariant =
    platform === "web" &&
    customWebPlatform.length > 0 &&
    customWebPlatform !== "web" &&
    isLocalModuleImport(moduleName);

  if (shouldResolveCustomWebVariant) {
    const overlayContext = {
      ...context,
      // Resolve only "<custom-platform>.<ext>" variants in overlay mode.
      sourceExts: context.sourceExts.map((ext) => `${customWebPlatform}.${ext}`),
      preferNativePlatform: false,
    };

    try {
      return defaultResolveRequest(overlayContext, moduleName, null);
    } catch {
      // Ignore overlay misses and continue with normal web resolution.
    }
  }

  return defaultResolveRequest(context, moduleName, platform);
}

// Lucide is imported per icon (R6); the package root re-exports all ~1,900 icons. Its provider sits
// only behind the root, so this subpath reaches the same context module the icons use.
const lucideContextPath = path.join(
  path.dirname(require.resolve("lucide-react-native")),
  "../esm/context.mjs",
);

// The browser e2e suite runs against a production web export (e2e/support/global-setup.ts) and
// some specs count React commits through <Profiler> (utils/render-profiler.tsx), which only
// reports in development or in React DOM's profiling build. That export sets this flag.
const useReactProfilingBuild = process.env.PASEO_WEB_REACT_PROFILING === "1";

config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (useReactProfilingBuild && platform === "web" && moduleName === "react-dom/client") {
    return defaultResolveRequest(context, "react-dom/profiling", platform);
  }
  if (moduleName === "lucide-react-native/context") {
    return { type: "sourceFile", filePath: lucideContextPath };
  }
  if (isFdroidBuild && platform === "android" && fdroidModuleOverrides[moduleName]) {
    return resolveWithCustomWebOverlay(context, fdroidModuleOverrides[moduleName], platform);
  }

  return resolveWithCustomWebOverlay(context, moduleName, platform);
};

if (process.env.PASEO_SERVE_SIM_PREVIEW === "1") {
  const { simMiddleware } = require("serve-sim/middleware");
  const originalEnhanceMiddleware = config.server?.enhanceMiddleware;
  config.server = config.server ?? {};
  config.server.enhanceMiddleware = (metroMiddleware, server) => {
    const middleware = originalEnhanceMiddleware
      ? originalEnhanceMiddleware(metroMiddleware, server)
      : metroMiddleware;
    const serveSimulator = simMiddleware({
      basePath: "/.sim",
      device: process.env.PASEO_SERVE_SIM_DEVICE_UDID,
    });
    return (req, res, next) => {
      serveSimulator(req, res, (error) => {
        if (error) {
          if (next) {
            next(error);
            return;
          }
          throw error;
        }
        middleware(req, res, next);
      });
    };
  };
}

module.exports = config;
