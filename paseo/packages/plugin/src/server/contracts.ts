import type { PaseoApi } from "@getpaseo/client";
import type { ZodType, input as ZodInput, output as ZodOutput } from "zod";
import type { PluginRpcContract } from "../rpc.js";
import type { PluginCleanup } from "../contracts.js";
import type { ProviderRegistration } from "./provider.js";
import type { UsageSourceRegistration } from "./usage.js";
import type { PluginLifecycleRegistration } from "./lifecycle.js";
import type {
  NotifyTransportRegistration,
  PluginNotification,
  PluginNotifyOutcome,
} from "./notify.js";

export interface PluginHandlerContext {
  paseo: PaseoApi;
}

export type PluginSettingsState<Schema extends ZodType> =
  | {
      status: "ready";
      revision: string;
      values: ZodOutput<Schema>;
    }
  | {
      status: "invalid";
      revision: string;
      error: string;
    };

export interface PluginSettings<Schema extends ZodType> {
  read(): Promise<PluginSettingsState<Schema>>;
  subscribe(listener: (state: PluginSettingsState<Schema>) => void | Promise<void>): PluginCleanup;
}

export interface PluginServerContext extends PluginLifecycleRegistration {
  registerSettings<Schema extends ZodType>(
    definition: import("../settings.js").SettingsDefinition<Schema>,
  ): PluginSettings<Schema>;
  handle<InputSchema extends ZodType, OutputSchema extends ZodType>(
    contract: PluginRpcContract<InputSchema, OutputSchema>,
    handler: (
      input: ZodOutput<InputSchema>,
      context: PluginHandlerContext,
    ) => ZodInput<OutputSchema> | Promise<ZodInput<OutputSchema>>,
  ): void;
  registerProvider(provider: ProviderRegistration): void;
  registerUsageSource(source: UsageSourceRegistration): void;
  /**
   * Push a JSON event (at most 256 KiB) to this plugin's client on every app that is listening
   * (`client.events`). Missing on hosts without server_info.features.pluginEvents: check first.
   * Name: lowercase, `[a-z][a-z0-9._-]*`.
   */
  emit?(name: string, data: unknown): void;
  /** Ask the daemon's one notifier to buzz the phone. Missing on hosts older than the notifier. */
  notify?(notification: PluginNotification): Promise<PluginNotifyOutcome>;
  /** Deliver the notifier's notifications to devices only this plugin holds (one per plugin). */
  registerNotifyTransport?(transport: NotifyTransportRegistration): void;
}

export type PluginServerContribution = (server: PluginServerContext) => PluginCleanup;
