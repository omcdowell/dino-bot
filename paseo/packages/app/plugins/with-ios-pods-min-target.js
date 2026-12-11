const { withPodfile } = require("expo/config-plugins");

// Xcode 27 refuses any target whose IPHONEOS_DEPLOYMENT_TARGET is below 15.0, and some pods still
// declare older minimums (SDWebImage 9.0, ReachabilitySwift 12.0, RNSVG 12.4, RNCAsyncStorage 13.4),
// so the archive fails. This adds a step to the Podfile's post_install that raises every Pods
// target (and the Pods project) below the app's own minimum to that minimum. Targets already above
// it are left alone. The minimum is the Podfile's own `ios.deploymentTarget` property, which
// expo-build-properties writes from app.config.js (IOS_DEPLOYMENT_TARGET): one place, not two.
const MARKER = "# dinobot: raise pods below the app's minimum iOS";
const POST_INSTALL_START = "  post_install do |installer|\n";
const POST_INSTALL_END = "\n  end\n";

const POST_INSTALL_STEP = `    ${MARKER} (plugins/with-ios-pods-min-target.js)
    pods_min_ios = podfile_properties['ios.deploymentTarget']
    raise "ios.deploymentTarget is not set in Podfile.properties.json (expo-build-properties in app.config.js)" if pods_min_ios.to_s.empty?
    pods_raised = []
    pods_project = installer.pods_project
    ([[nil, pods_project.build_configurations]] + pods_project.targets.map { |t| [t.name, t.build_configurations] }).each do |pods_name, pods_configs|
      pods_configs.each do |c|
        v = c.build_settings['IPHONEOS_DEPLOYMENT_TARGET']
        next if v.nil? || Gem::Version.new(v.to_s) >= Gem::Version.new(pods_min_ios)
        c.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = pods_min_ios
        pods_raised << "#{pods_name || 'Pods project'} #{c.name} #{v}"
      end
    end
    Pod::UI.puts "[dinobot] pods deployment target raised to #{pods_min_ios} in #{pods_raised.length} configs#{pods_raised.empty? ? '' : ': ' + pods_raised.join(', ')}"
`;

function configurePodsMinTarget(contents) {
  if (contents.includes(MARKER)) {
    return contents;
  }
  // Last in post_install, after react_native_post_install, so nothing lowers a target again.
  const start = contents.indexOf(POST_INSTALL_START);
  const end =
    start < 0 ? -1 : contents.indexOf(POST_INSTALL_END, start + POST_INSTALL_START.length);
  if (end < 0) {
    throw new Error(
      "Could not find the Podfile post_install block to raise pods' deployment target",
    );
  }
  return `${contents.slice(0, end + 1)}${POST_INSTALL_STEP}${contents.slice(end + 1)}`;
}

function withIosPodsMinTarget(config) {
  return withPodfile(config, (modConfig) => {
    modConfig.modResults.contents = configurePodsMinTarget(modConfig.modResults.contents);
    return modConfig;
  });
}

module.exports = withIosPodsMinTarget;
module.exports.configurePodsMinTarget = configurePodsMinTarget;
