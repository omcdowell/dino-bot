import { describe, expect, it } from "vitest";
import {
  buildLegacyPluginSurfaceRedirectRoute,
  buildPluginSurfaceRoute,
  parsePluginSurfaceRoute,
  pluginScreenParamsFromRoute,
  pluginScreenStackId,
} from "./routes";

describe("buildPluginSurfaceRoute", () => {
  it("keeps direct surfaces and sidebar contributions in separate route namespaces", () => {
    expect(buildPluginSurfaceRoute("host/one", "review", { kind: "surface", id: "overview" })).toBe(
      "/h/host%2Fone/plugin/review/surface/overview",
    );
    expect(buildPluginSurfaceRoute("host/one", "review", { kind: "sidebar", id: "overview" })).toBe(
      "/h/host%2Fone/plugin/review/sidebar/overview",
    );
  });

  it("puts screen params in the query under their own prefix, encoded", () => {
    expect(
      buildPluginSurfaceRoute(
        "local",
        "bots",
        { kind: "surface", id: "bot" },
        { botId: "bot 2", "a&b": "x=y" },
      ),
    ).toBe("/h/local/plugin/bots/surface/bot?param.botId=bot%202&param.a%26b=x%3Dy");
    expect(buildPluginSurfaceRoute("local", "bots", { kind: "surface", id: "bot" }, {})).toBe(
      "/h/local/plugin/bots/surface/bot",
    );
  });

  it("redirects legacy plugin surface URLs to their sidebar contribution identity", () => {
    expect(buildLegacyPluginSurfaceRedirectRoute("host/one", "review", "overview/item")).toBe(
      "/h/host%2Fone/plugin/review/sidebar/overview%2Fitem",
    );
  });
});

describe("parsePluginSurfaceRoute", () => {
  it("reads both route namespaces back from the paths buildPluginSurfaceRoute produces", () => {
    expect(
      parsePluginSurfaceRoute(
        buildPluginSurfaceRoute("host/one", "review", { kind: "surface", id: "overview" }),
      ),
    ).toEqual({
      serverId: "host/one",
      pluginId: "review",
      identity: { kind: "surface", id: "overview" },
    });
    expect(parsePluginSurfaceRoute("/h/local/plugin/review/sidebar/item")).toEqual({
      serverId: "local",
      pluginId: "review",
      identity: { kind: "sidebar", id: "item" },
    });
  });

  it("ignores routes that are not plugin screens", () => {
    expect(parsePluginSurfaceRoute("/h/local/workspace/abc")).toBeNull();
    expect(parsePluginSurfaceRoute("/h/local/plugin/review/settings/general")).toBeNull();
  });
});

describe("pluginScreenParamsFromRoute", () => {
  function searchParams(route: string): Record<string, string | string[]> {
    // Expo Router's search params: the route's segments merged with its query.
    const url = new URL(route, "http://paseo.test");
    return {
      serverId: "local",
      pluginId: "bots",
      contributionKind: "surface",
      contributionId: "bot",
      ...Object.fromEntries(url.searchParams),
    };
  }

  it("round-trips params whose keys match the route's own segments", () => {
    const params = { serverId: "x", pluginId: "y", botId: "bot-2" };
    const route = buildPluginSurfaceRoute("local", "bots", { kind: "surface", id: "bot" }, params);
    expect(pluginScreenParamsFromRoute(searchParams(route))).toEqual(params);
  });

  it("ignores the route's segments and non-string values", () => {
    expect(
      pluginScreenParamsFromRoute({
        serverId: "local",
        contributionId: "bot",
        "param.botId": "bot-2",
        "param.tags": ["a", "b"],
        "param.missing": undefined,
      }),
    ).toEqual({ botId: "bot-2" });
  });
});

describe("pluginScreenStackId", () => {
  const route = {
    pluginId: "bots",
    contributionKind: "surface",
    contributionId: "bot",
  };

  it("is the same for the same screen and params, whatever else rides in the search params", () => {
    expect(pluginScreenStackId({ ...route, "param.botId": "a", "param.tab": "logs" })).toBe(
      pluginScreenStackId({ "param.tab": "logs", ...route, "param.botId": "a", extra: "x" }),
    );
  });

  it("differs by contribution and by screen params", () => {
    const base = pluginScreenStackId(route);
    expect(pluginScreenStackId({ ...route, contributionId: "other" })).not.toBe(base);
    expect(pluginScreenStackId({ ...route, contributionKind: "sidebar" })).not.toBe(base);
    expect(pluginScreenStackId({ ...route, pluginId: "review" })).not.toBe(base);
    expect(pluginScreenStackId({ ...route, "param.botId": "a" })).not.toBe(base);
    expect(pluginScreenStackId({ ...route, "param.botId": "a" })).not.toBe(
      pluginScreenStackId({ ...route, "param.botId": "b" }),
    );
  });

  it("cannot be forged by a param value that contains a separator", () => {
    expect(pluginScreenStackId({ ...route, contributionId: "bot\u0000x" })).not.toBe(
      pluginScreenStackId({ ...route, "param.x": "" }),
    );
  });
});
