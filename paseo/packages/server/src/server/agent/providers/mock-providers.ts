import type { DevProviderFactories } from "../provider-registry.js";
import { MockLoadTestAgentClient } from "./mock-load-test-agent.js";
import { MockSlowProviderClient } from "./mock-slow-provider.js";

/**
 * Client factories for the dev-only providers in DEV_AGENT_PROVIDER_DEFINITIONS. Only
 * `loadMockProviderFactories` (dynamic import) and tests load this module, so a production
 * daemon never loads the mock providers.
 */
export const MOCK_PROVIDER_FACTORIES: DevProviderFactories = {
  mock: (logger) => new MockLoadTestAgentClient(logger),
  "mock-slow": () => new MockSlowProviderClient(),
};
