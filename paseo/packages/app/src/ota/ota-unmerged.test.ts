import { describe, expect, it } from "vitest";
import ts from "typescript";
import { sortChanges, storageRisks, testFlightIds } from "../../scripts/ota-unmerged.mjs";

describe("sortChanges", () => {
  it("separates what the app gets from what the installed daemon would need", () => {
    const changes = sortChanges([
      "paseo/packages/app/src/a.ts",
      "paseo/packages/app/src/a.test.ts",
      "paseo/packages/server/src/b.ts",
      "paseo/packages/server/src/b.test.ts",
      "paseo/packages/protocol/src/c.ts",
      "paseo/packages/desktop/src/d.ts",
      "plugins/bots/index.js",
      "paseo/docs/x.md",
      "README.md",
    ]);
    expect(changes.app).toEqual(["paseo/packages/app/src/a.ts"]);
    expect(changes.daemon).toEqual([
      "paseo/packages/server/src/b.ts",
      "paseo/packages/protocol/src/c.ts",
      "plugins/bots/index.js",
    ]);
  });
});

describe("storageRisks", () => {
  const files = {
    "stores/drafts.ts": `import AsyncStorage from "@react-native-async-storage/async-storage";
      import { clean } from "./clean"; export const save = (d) => AsyncStorage.setItem("d", clean(d));`,
    "stores/clean.ts": `import type { Draft } from "@/types/draft"; export const clean = (d: Draft) => JSON.stringify(d);`,
    "types/draft.ts": `import type { Image } from "./image"; export interface Draft { text: string; images: Image[] }`,
    "types/image.ts": `export interface Image { url: string } export const size = () => 1;`,
    "ui/button.tsx": `import { save } from "@/stores/drafts"; export const Button = () => null;`,
  };
  const risksOf = (changes: Record<string, string>) => {
    const before = new Map(Object.entries(files));
    return storageRisks({ ts, before, after: new Map([...before, ...Object.entries(changes)]) });
  };

  it("lets a change through that stored data cannot depend on", () => {
    expect(
      risksOf({
        "ui/button.tsx": `import { save } from "@/stores/drafts"; export const Button = () => 1;`,
        "types/image.ts": `// a comment\nexport interface Image { url: string }\nexport const size = () => 2;`,
        "stores/drafts.ts": `// why\n${files["stores/drafts.ts"]}`,
      }),
    ).toEqual([]);
  });

  it("names the store, what it uses, and types it reaches through other files", () => {
    expect(
      risksOf({
        "stores/drafts.ts": files["stores/drafts.ts"].replace('"d"', '"d2"'),
        "stores/clean.ts": files["stores/clean.ts"].replace("stringify(d)", "stringify([d])"),
        "types/image.ts": `export interface Image { path: string }`,
      }),
    ).toEqual([
      "stores/clean.ts (used by code that stores data)",
      "stores/drafts.ts (stores data on the phone)",
      "types/image.ts (a type or schema that stored data may use)",
    ]);
  });

  it("names a new file that stores data", () => {
    const risks = risksOf({ "new.ts": `import { File } from "expo-file-system";` });
    expect(risks).toEqual(["new.ts (stores data on the phone)"]);
  });
});

describe("testFlightIds", () => {
  const TEAM = "MADEUP1234";
  const PROJECT = "00000000-1111-4222-8333-444444444444";
  const served = (ios: object = {}, eas: object = {}, metadata: object = {}) => ({
    metadata,
    extra: {
      expoClient: {
        ios: { bundleIdentifier: "com.dinobot.test", appleTeamId: TEAM, ...ios },
        extra: { eas: { projectId: PROJECT, ...eas } },
      },
    },
  });

  it("takes both from the served update, a preview too", () => {
    const ids = { teamId: TEAM, projectId: PROJECT };
    expect(testFlightIds(served(), "public-25")).toEqual(ids);
    expect(testFlightIds(served({}, {}, { preview: "fix/x 1234567" }), "public-25")).toEqual(ids);
  });

  it("asks for a normal phone update when the build has none", () => {
    const rolledBack = { metadata: { rollbackToEmbedded: "true" }, extra: {} };
    for (const manifest of [null, rolledBack]) {
      expect(() => testFlightIds(manifest, "public-26")).toThrow(
        /no normal update for public-26.*phone-update\.sh/,
      );
    }
  });

  it("refuses a value that is missing or malformed, and another app's update", () => {
    const refused: [object, RegExp][] = [
      [{ metadata: {} }, /bundle ID/],
      [served({ bundleIdentifier: "com.example.other" }), /bundle ID/],
      [served({ appleTeamId: undefined }), /team ID/],
      [served({ appleTeamId: "madeup1234" }), /team ID/],
      [served({ appleTeamId: "MADEUP12345" }), /team ID/],
      [served({}, { projectId: undefined }), /project ID/],
      [served({}, { projectId: "not-a-uuid" }), /project ID/],
    ];
    for (const [manifest, why] of refused) {
      expect(() => testFlightIds(manifest, "public-25")).toThrow(why);
    }
  });
});
