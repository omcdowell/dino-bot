import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { lucideNodeByName } from "@/on-demand/lucide";
import { Icon, resolvePluginIcon } from "./icons";

const TABLE_FILE = path.resolve(__dirname, "../on-demand/lucide-icons.txt");
// The app reads the table as a Metro asset; the test reads the same file from disk.
const readTable = async () => readFileSync(TABLE_FILE, "utf8");

describe("Icon", () => {
  it("renders a Lucide icon named at run time with the requested presentation", () => {
    const element = Icon({ name: "Settings", size: 18, color: "#123456" });
    expect(element).toMatchObject({ props: { size: 18, color: "#123456" } });
    expect(element?.type).toBe(resolvePluginIcon("Settings"));
  });

  it("renders nothing for a name that is not an icon export", () => {
    expect(Icon({ name: "createLucideIcon" })).toBeNull();
    expect(() => resolvePluginIcon("not-an-icon")).toThrow("Unknown Lucide icon");
  });
});

describe("on-demand Lucide table", () => {
  it("is built from the installed lucide-react-native (run scripts/build-lucide-table.mjs)", () => {
    const table = JSON.parse(readFileSync(TABLE_FILE, "utf8")) as {
      version: string;
    };
    const require = createRequire(__filename);
    const entry = require.resolve("lucide-react-native");
    const manifest = JSON.parse(
      readFileSync(path.resolve(path.dirname(entry), "../../package.json"), "utf8"),
    ) as { version: string };
    expect(table.version).toBe(manifest.version);
  });

  it("finds a drawing under every export name and nothing for unknown names", async () => {
    const settings = await lucideNodeByName("Settings", readTable);
    expect(settings?.length).toBeGreaterThan(0);
    expect(await lucideNodeByName("SettingsIcon", readTable)).toEqual(settings);
    expect(await lucideNodeByName("LucideSettings", readTable)).toEqual(settings);
    expect(await lucideNodeByName("NotALucideIcon", readTable)).toBeNull();
    expect(await lucideNodeByName("toString", readTable)).toBeNull();
  });
});
