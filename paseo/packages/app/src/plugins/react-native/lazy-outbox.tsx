import type {
  PluginDraft,
  PluginDraftOptions,
  PluginOutbox,
  PluginOutboxOptions,
} from "@getpaseo/plugin/client/react-native";

interface OutboxModule {
  usePluginOutbox(options: PluginOutboxOptions): PluginOutbox;
  usePluginDraft(options: PluginDraftOptions): PluginDraft;
}

// Loaded on first use, like ./lazy-dictation: the stores reach back into this runtime through
// plugins/registry (an import cycle) and must not be read while those modules evaluate.
function loadOutbox(): OutboxModule {
  return require("./outbox") as OutboxModule;
}

export function usePluginOutbox(options: PluginOutboxOptions): PluginOutbox {
  return loadOutbox().usePluginOutbox(options);
}

export function usePluginDraft(options: PluginDraftOptions): PluginDraft {
  return loadOutbox().usePluginDraft(options);
}
