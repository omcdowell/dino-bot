import type { AgentModelDefinition } from "@getpaseo/protocol/agent-types";
import { formatThinkingOptionLabel } from "@/agent-controls/labels";
import { findModelByReference } from "@/provider-selection/model-catalog";
import { shortModelName } from "@/utils/model-label";

export interface ComposerChipLabels {
  /** A short model name ("Opus 5.5"); null when the agent names no model and none is the default. */
  model: string | null;
  /** The thinking level as the composer says it ("Medium", "Extra high"); null: none. */
  thinking: string | null;
}

/**
 * What a composer model chip says for an agent: the catalogue's name for its model, shortened, and
 * its thinking level as the composer's thinking control names it. Without the catalogue (still
 * loading, or the provider lists nothing) the ids are spelled out ("claude-opus-5-5" -> "Opus 5.5").
 */
export function resolveComposerChipLabels(input: {
  models: AgentModelDefinition[] | null;
  model: string | null;
  thinkingOptionId: string | null;
}): ComposerChipLabels {
  const modelId = input.model?.trim() ?? "";
  const row = modelId
    ? findModelByReference(input.models, modelId)
    : (input.models?.find((m) => m.isDefault) ?? null);
  const name = row?.label?.trim() || modelId;
  const thinkingId =
    input.thinkingOptionId?.trim() || (modelId ? "" : (row?.defaultThinkingOptionId ?? ""));
  const option = thinkingId ? row?.thinkingOptions?.find((o) => o.id === thinkingId) : undefined;
  return {
    model: name ? shortModelName(name) : null,
    thinking: thinkingId ? formatThinkingOptionLabel(option ?? { id: thinkingId }) : null,
  };
}
