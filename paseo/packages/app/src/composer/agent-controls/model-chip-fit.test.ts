import { describe, expect, it } from "vitest";
import { emptyThinkingFit, nextThinkingFit, type ThinkingFitState } from "./model-chip-fit";

function measure(widths: { labels: number; model: number; thinking: number }): ThinkingFitState {
  let s = emptyThinkingFit("GPT 6.3 Astra\nPersistent");
  s = nextThinkingFit(s, { model: widths.model });
  s = nextThinkingFit(s, { thinking: widths.thinking });
  s = nextThinkingFit(s, { labels: widths.labels });
  return s;
}

describe("nextThinkingFit", () => {
  it("keeps a thinking label that fits when the web rounds each width to whole pixels", () => {
    // Seen on the web app: 87.56 + 4 + 65.83 = 157.39 px of labels, read by onLayout as 88, 66 and 157.
    expect(measure({ labels: 157, model: 88, thinking: 66 }).roomWhenHidden).toBeNull();
  });

  it("keeps it at exact widths", () => {
    expect(measure({ labels: 157.39, model: 87.56, thinking: 65.83 }).roomWhenHidden).toBeNull();
  });

  it("hides the thinking label when the row is clearly too narrow", () => {
    expect(measure({ labels: 120, model: 88, thinking: 66 }).roomWhenHidden).toBe(120);
  });

  it("shows it again when a new, shorter label fits the room seen", () => {
    const hidden = measure({ labels: 120, model: 88, thinking: 66 });
    expect(nextThinkingFit(hidden, { thinking: 28 }).roomWhenHidden).toBeNull();
  });

  it("waits until all three widths are measured", () => {
    let s = emptyThinkingFit("k");
    s = nextThinkingFit(s, { labels: 10 });
    s = nextThinkingFit(s, { model: 88 });
    expect(s.roomWhenHidden).toBeNull();
  });
});
