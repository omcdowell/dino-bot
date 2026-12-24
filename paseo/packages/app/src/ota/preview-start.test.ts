import { describe, expect, it } from "vitest";
import {
  decidePreviewStart,
  parsePreviewStarts,
  previewOfManifest,
  startApp,
  type PreviewPhone,
  type PreviewStarts,
} from "./preview-start";

describe("previewOfManifest", () => {
  it("names the preview, and is null for a normal update or the built-in JS", () => {
    expect(previewOfManifest({ metadata: { preview: "fix/x 1a2b3c4" } })).toEqual({
      name: "fix/x 1a2b3c4",
    });
    for (const normal of [{ metadata: {} }, { metadata: { preview: "" } }, {}, null, undefined]) {
      expect(previewOfManifest(normal)).toBeNull();
    }
  });
});

describe("decidePreviewStart", () => {
  it("steps aside after two starts in a row that never reached the background, and stays aside", () => {
    let stored: PreviewStarts | null = null;
    const start = () => {
      const decision = decidePreviewStart("p1", stored);
      stored = parsePreviewStarts(JSON.stringify(decision.starts));
      return decision.stepAside;
    };
    expect([start(), start(), start(), start()]).toEqual([false, false, true, true]);
  });

  it("counts from zero after the background, and for another preview", () => {
    expect(decidePreviewStart("p1", { updateId: "p1", unfinished: 0 }).stepAside).toBe(false);
    expect(decidePreviewStart("p2", { updateId: "p1", unfinished: 2 })).toEqual({
      stepAside: false,
      starts: { updateId: "p2", unfinished: 1 },
    });
  });

  it("reads a damaged record as no record", () => {
    for (const raw of [undefined, null, "", "{", "null", '{"updateId":1}', 3]) {
      expect(parsePreviewStarts(raw)).toBeNull();
    }
  });
});

/** A phone whose NSUserDefaults outlive a start, as on the real one. */
function fakePhone(updates: Partial<PreviewPhone["updates"]>) {
  const defaults: Record<string, unknown> = {};
  let calls: string[] = [];
  let listeners: ((state: string) => void)[] = [];
  const phone: PreviewPhone = {
    os: "ios",
    settings: {
      get: (key) => defaults[key],
      set: (values) => {
        calls.push("write");
        Object.assign(defaults, values);
      },
    },
    appState: {
      addEventListener: (_type, listener) => {
        calls.push("listen");
        listeners.push(listener);
      },
    },
    appRegistry: { registerComponent: (name) => calls.push(`register ${name}`) },
    updates: {
      isEnabled: true,
      isEmbeddedLaunch: false,
      updateId: "u-1",
      manifest: { metadata: { preview: "drafts" } },
      setUpdateURLAndRequestHeadersOverride: (value) => calls.push(`override ${value}`),
      reloadAsync: async () => {
        calls.push("reload");
      },
      ...updates,
    },
  };
  return {
    defaults,
    /** One start of the app; returns what it did, in order. */
    start() {
      calls = [];
      listeners = [];
      startApp(phone, () => calls.push("load app"));
      return calls;
    },
    goTo(state: string) {
      for (const listener of listeners) listener(state);
    },
  };
}

describe("startApp", () => {
  // Counted before anything of the preview loads, or a crash while it loads would not count.
  const normalStart = ["write", "listen", "load app"];

  it("steps aside at the third start after two that never reached the background", () => {
    const phone = fakePhone({});
    expect([phone.start(), phone.start()]).toEqual([normalStart, normalStart]);
    // The empty root first: React Native crashes when the native side finds no "main". And no
    // "load app": beside the built-in JS, the rest of the preview crashes react-native-unistyles.
    expect(phone.start()).toEqual(["write", "register main", "override null", "reload"]);
  });

  it("a start the user left normally does not count", () => {
    const phone = fakePhone({});
    phone.start();
    phone.start();
    phone.goTo("background");
    expect([phone.start(), phone.start()]).toEqual([normalStart, normalStart]);
  });

  it("counts again once the app is back in front", () => {
    const phone = fakePhone({});
    phone.start();
    phone.goTo("background");
    phone.goTo("active");
    phone.start();
    expect(phone.start()).not.toContain("load app");
  });

  it.each([
    ["a normal update", { manifest: { metadata: {} } }],
    ["the JS built into the app", { isEmbeddedLaunch: true }],
    ["a build without updates", { isEnabled: false }],
  ])("%s only loads the app: never counted, never steps aside", (_name, updates) => {
    const phone = fakePhone(updates);
    const only = ["load app"];
    expect([phone.start(), phone.start(), phone.start()]).toEqual([only, only, only]);
    expect(phone.defaults).toEqual({});
  });
});
