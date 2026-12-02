import {
  test,
  verifyProviderSettings,
  verifyCompactModelIcon,
  verifyExistingAgentModelIcon,
} from "../support/helpers/plugin-provider-icons";

test("plugin provider icons follow the model through settings and the wide and compact agent composer", async ({
  providerIcons,
}) => {
  await verifyProviderSettings(providerIcons);
  await verifyExistingAgentModelIcon(providerIcons);
  await verifyCompactModelIcon(providerIcons);
});
