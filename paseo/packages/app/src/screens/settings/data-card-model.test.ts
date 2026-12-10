import { describe, expect, it } from "vitest";
import { canErase, formatBytes, parseDataSummary, summaryLine } from "./data-card-model";

describe("data card model", () => {
  it("hides the card on hosts without data commands", () => {
    expect(parseDataSummary(null)).toBeNull();
    expect(parseDataSummary({ available: false })).toBeNull();
  });

  it("reads the summary and describes it in one line", () => {
    const s = parseDataSummary({
      available: true,
      root: "/data",
      bots: ["ada", 3],
      chats: 2,
      bytes: { bots: 1500, chats: 500, media: 0, ledger: 0 },
      exports: [{ file: "/data/exports/a.tar.gz", name: "a.tar.gz", bytes: 10 }, { bad: true }],
    });
    expect(s?.bots).toEqual(["ada"]);
    expect(s?.exports).toHaveLength(1);
    expect(summaryLine(s!)).toBe("1 bot, 2 chats, 2 kB on /data.");
    expect(formatBytes(2_500_000)).toBe("2.5 MB");
  });

  it("erases only when the typed name matches", () => {
    expect(canErase({ bot: "ada", typed: "ad", busy: false })).toBe(false);
    expect(canErase({ bot: "ada", typed: " ada ", busy: false })).toBe(true);
    expect(canErase({ bot: "ada", typed: "ada", busy: true })).toBe(false);
    expect(canErase({ bot: null, typed: "", busy: false })).toBe(false);
  });
});
