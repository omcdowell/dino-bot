import { describe, expect, it } from "vitest";
import type { AgentModelDefinition } from "@getpaseo/protocol/agent-types";
import { resolveComposerChipLabels } from "./labels";

const models: AgentModelDefinition[] = [
  {
    provider: "optchat-cc",
    id: "claude-opus-5-5",
    label: "Claude Opus 5.5",
    isDefault: true,
    defaultThinkingOptionId: "high",
    thinkingOptions: [
      { id: "medium", label: "Medium" },
      { id: "xhigh", label: "Xhigh" },
    ],
  },
  { provider: "optchat-cc", id: "opus", label: "Opus" },
];

describe("resolveComposerChipLabels", () => {
  it("names the model from the catalogue, short, and the thinking level as the composer does", () => {
    expect(
      resolveComposerChipLabels({ models, model: "claude-opus-5-5", thinkingOptionId: "medium" }),
    ).toEqual({
      model: "Opus 5.5",
      thinking: "Medium",
    });
    expect(
      resolveComposerChipLabels({ models, model: "claude-opus-5-5", thinkingOptionId: "xhigh" })
        .thinking,
    ).toBe("Extra high");
  });

  it("spells out the ids without a catalogue", () => {
    expect(
      resolveComposerChipLabels({
        models: null,
        model: "claude-opus-5-5",
        thinkingOptionId: "medium",
      }),
    ).toEqual({
      model: "Opus 5.5",
      thinking: "Medium",
    });
    expect(
      resolveComposerChipLabels({
        models: null,
        model: "gemini-4-hydrogen",
        thinkingOptionId: null,
      }),
    ).toEqual({
      model: "Gemini 4 Hydrogen",
      thinking: null,
    });
  });

  it("shows the catalogue's default when the agent names no model (the engine's own default)", () => {
    expect(resolveComposerChipLabels({ models, model: null, thinkingOptionId: null })).toEqual({
      model: "Opus 5.5",
      thinking: "High",
    });
    expect(
      resolveComposerChipLabels({ models: null, model: null, thinkingOptionId: null }),
    ).toEqual({
      model: null,
      thinking: null,
    });
  });
});
