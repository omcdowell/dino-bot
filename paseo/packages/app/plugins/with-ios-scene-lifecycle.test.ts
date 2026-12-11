import { describe, expect, it } from "vitest";

const {
  configureSceneAppDelegate,
  configureSceneInfoPlist,
  SCENE_DELEGATE_SOURCE,
} = require("./with-ios-scene-lifecycle");
const { configurePasteInputAppDelegate } = require("./with-paste-input");

// The Expo SDK 54 template AppDelegate.swift, trimmed to the parts the plugins touch.
const TEMPLATE = [
  "@UIApplicationMain",
  "public class AppDelegate: ExpoAppDelegate {",
  "  var window: UIWindow?",
  "",
  "  var reactNativeDelegate: ExpoReactNativeFactoryDelegate?",
  "  var reactNativeFactory: RCTReactNativeFactory?",
  "",
  "  public override func application(",
  "    _ application: UIApplication,",
  "    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil",
  "  ) -> Bool {",
  "    bindReactNativeFactory(factory)",
  "",
  "#if os(iOS) || os(tvOS)",
  "    window = UIWindow(frame: UIScreen.main.bounds)",
  "    factory.startReactNative(",
  '      withModuleName: "main",',
  "      in: window,",
  "      launchOptions: launchOptions)",
  "#endif",
  "",
  "    return super.application(application, didFinishLaunchingWithOptions: launchOptions)",
  "  }",
  "",
  "  // Linking API",
  "  public override func application(",
  "}",
].join("\n");

function expectSceneStart(configured: string) {
  expect(configured).not.toContain("window = UIWindow(frame: UIScreen.main.bounds)");
  expect(configured).toContain(
    "  func startReactNative(in window: UIWindow, launchOptions: [UIApplication.LaunchOptionsKey: Any]?) {",
  );
  expect(configured).toContain(
    "    appLaunchOptions = launchOptions\n    return super.application(application, didFinishLaunchingWithOptions: launchOptions)",
  );
  expect(configured).toContain("  var appLaunchOptions: [UIApplication.LaunchOptionsKey: Any]?\n");
  // React Native starts in the scene's window, then paste input is registered.
  expect(configured).toContain(
    "      in: window,\n      launchOptions: launchOptions)\n    PasteInputModule.setup(factory.rootViewFactory)\n#endif\n  }",
  );
  expect(configured.indexOf("func startReactNative(in window")).toBeLessThan(
    configured.indexOf("// Linking API"),
  );
}

describe("withIosSceneLifecycle", () => {
  it("declares one window scene served by SceneDelegate", () => {
    const plist = configureSceneInfoPlist({ CFBundleName: "DinoBot" });
    expect(plist.CFBundleName).toBe("DinoBot");
    expect(plist.UIApplicationSceneManifest).toEqual({
      UIApplicationSupportsMultipleScenes: false,
      UISceneConfigurations: {
        UIWindowSceneSessionRoleApplication: [
          {
            UISceneConfigurationName: "Default Configuration",
            UISceneDelegateClassName: "$(PRODUCT_MODULE_NAME).SceneDelegate",
          },
        ],
      },
    });
  });

  it("moves the React Native start out of didFinishLaunching (paste input applied first)", () => {
    const configured = configureSceneAppDelegate(configurePasteInputAppDelegate(TEMPLATE));
    expectSceneStart(configured);
    expect(configured.match(/PasteInputModule\.setup/g)).toHaveLength(1);
    expect(configureSceneAppDelegate(configured)).toBe(configured);
  });

  it("keeps the paste input anchor when paste input is applied after it", () => {
    const configured = configurePasteInputAppDelegate(configureSceneAppDelegate(TEMPLATE));
    expectSceneStart(configured);
    expect(configured.match(/PasteInputModule\.setup/g)).toHaveLength(1);
  });

  it("fails loudly when the template changes", () => {
    expect(() => configureSceneAppDelegate("public class AppDelegate {}")).toThrow(
      /block not found/,
    );
  });

  it("hands scene events back to the AppDelegate", () => {
    for (const call of [
      "appDelegate.startReactNative(in: window, launchOptions: launchOptions)",
      "launchOptions[.url] = url",
      "appDelegate.application(UIApplication.shared, open: context.url, options: options)",
      "UIApplication.shared, continue: userActivity",
      "appDelegate?.applicationDidBecomeActive(UIApplication.shared)",
      "appDelegate?.applicationDidEnterBackground(UIApplication.shared)",
    ]) {
      expect(SCENE_DELEGATE_SOURCE).toContain(call);
    }
  });

  it("hands a cold-start link to the AppDelegate's open URL before React Native starts", () => {
    // expo-router starts at expo-linking's initial URL, which is only set by
    // application(_:open:); launchOptions alone left a cold start by link on /.
    const connect = SCENE_DELEGATE_SOURCE.slice(
      SCENE_DELEGATE_SOURCE.indexOf("willConnectTo session"),
      SCENE_DELEGATE_SOURCE.indexOf("openURLContexts URLContexts"),
    );
    const handOver = connect.indexOf("openURLs(connectionOptions.urlContexts, in: appDelegate)");
    const activity = connect.indexOf("continue: activity");
    const start = connect.indexOf("appDelegate.startReactNative(");
    expect(handOver).toBeGreaterThan(-1);
    expect(activity).toBeGreaterThan(-1);
    expect(handOver).toBeLessThan(start);
    expect(activity).toBeLessThan(start);
    expect(SCENE_DELEGATE_SOURCE).toMatch(
      /private func openURLs\([^)]*\) \{\n {4}for context in URLContexts \{[\s\S]*?appDelegate\.application\(UIApplication\.shared, open: context\.url/,
    );
  });
});
