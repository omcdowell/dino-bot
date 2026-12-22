/**
 * The parts of the Claude Agent SDK's types the SDK runtime uses, declared here: the plugin compiler follows every
 * import, types too, and the SDK's .d.ts pulls in @anthropic-ai/sdk and undici types the daemon does not carry.
 * test/cc-sdk-types.test.ts checks they still fit the SDK's own (typecheck time only).
 */

export type SdkPermissionResult = { behavior: "allow"; updatedInput?: Record<string, unknown> } | { behavior: "deny"; message: string; interrupt?: boolean };

export type SdkCanUseTool = (
  toolName: string,
  input: Record<string, unknown>,
  options: { signal: AbortSignal; toolUseID: string; title?: string; description?: string },
) => Promise<SdkPermissionResult>;

export type SdkEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type SdkSettingSource = "user" | "project" | "local";

export interface SdkOptions {
  model?: string;
  effort?: SdkEffort;
  sessionId?: string;
  /** Resume this Claude Code session (its transcript in the config folder) instead of starting a new one. */
  resume?: string;
  settings?: string;
  settingSources?: SdkSettingSource[];
  plugins?: Array<{ type: "local"; path: string }>;
  tools?: string[];
  strictMcpConfig?: boolean;
  extraArgs?: Record<string, string | null>;
  pathToClaudeCodeExecutable?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  systemPrompt?: string;
  canUseTool?: SdkCanUseTool;
  stderr?: (data: string) => void;
  /** One-shot calls (claude-complete.ts): one turn, no saved session, stopped through this. */
  maxTurns?: number;
  persistSession?: boolean;
  abortController?: AbortController;
}

export interface SdkUserMessage {
  type: "user";
  message: { role: "user"; content: string };
  parent_tool_use_id: null;
  session_id?: string;
  uuid?: `${string}-${string}-${string}-${string}-${string}`;
}

/** A message of the session, with the fields read (result, session_state_changed, rate_limit_event, command_lifecycle). */
export interface SdkMessage {
  type: string;
  subtype?: string;
  state?: unknown;
  command_uuid?: unknown;
  session_id?: unknown;
  rate_limit_info?: { rateLimitType?: string; utilization?: number; resetsAt?: number; status?: string };
}

export interface SdkQuery extends AsyncIterable<unknown> {
  interrupt(): Promise<unknown>;
  close(): void;
}

export interface ClaudeSdk {
  /** A streaming-input session (sdk-runtime.ts), or one prompt (claude-complete.ts). */
  query(params: { prompt: string | AsyncIterable<SdkUserMessage>; options: SdkOptions }): SdkQuery;
}
