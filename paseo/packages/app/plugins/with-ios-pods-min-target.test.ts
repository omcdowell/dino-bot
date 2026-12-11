import { describe, expect, it } from "vitest";

const { configurePodsMinTarget } = require("./with-ios-pods-min-target");

const PODFILE = [
  "target 'DinoBot' do",
  "  use_expo_modules!",
  "",
  "  post_install do |installer|",
  "    react_native_post_install(",
  "      installer,",
  "      config[:reactNativePath],",
  "    )",
  "  end",
  "end",
  "",
  "Dir.glob(File.join(__dir__, '..', 'targets', '**', 'pods.rb')).each do |target_file|",
  "  target target_name do",
  "  end",
  "end",
  "",
].join("\n");

describe("withIosPodsMinTarget", () => {
  it("raises pods to the Podfile's ios.deploymentTarget, last in post_install", () => {
    const configured = configurePodsMinTarget(PODFILE);
    const step = configured.indexOf("pods_min_ios = podfile_properties['ios.deploymentTarget']");

    expect(step).toBeGreaterThan(configured.indexOf("    )\n"));
    expect(step).toBeLessThan(configured.indexOf("  end\nend\n"));
    expect(configured).toContain("Gem::Version.new(v.to_s) >= Gem::Version.new(pods_min_ios)");
    expect(configured).not.toMatch(/'1[0-9]\.[0-9]'/);
    expect(configured.endsWith(PODFILE.slice(PODFILE.indexOf("  end\nend\n")))).toBe(true);
  });

  it("is applied once", () => {
    const configured = configurePodsMinTarget(PODFILE);
    expect(configurePodsMinTarget(configured)).toBe(configured);
  });

  it("fails when the Podfile has no post_install block", () => {
    expect(() => configurePodsMinTarget("target 'DinoBot' do\nend\n")).toThrow(/post_install/);
  });
});
