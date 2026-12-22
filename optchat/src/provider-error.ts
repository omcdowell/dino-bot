/** What a failed provider call said about itself: its HTTP status and how long it asked us to wait. */
export interface ProviderFailure {
  status?: number;
  /** Retry-After, in milliseconds. */
  retryAfterMs?: number;
}

/** Statuses that mean "too busy, come back later" rather than "this request is wrong". */
export const BUSY = new Set([429, 503, 529]);

/** Retry-After from response headers: `retry-after-ms`, or `retry-after` in seconds or as an HTTP date. */
export function retryAfterMs(headers: Headers, now = Date.now()): number | undefined {
  const ms = Number.parseFloat(headers.get('retry-after-ms') ?? '');
  if (Number.isFinite(ms) && ms >= 0) return ms;
  const value = headers.get('retry-after')?.trim();
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/**
 * What an error message gives away when the headers are gone: the SDKs start it with the status ("429 {...}"), and
 * pi-ai's own retry says "Server requested 120s retry delay" when the delay was over its limit.
 */
export function parseFailure(message: string): ProviderFailure {
  const status = /^(\d{3})\b/.exec(message.trim())?.[1];
  const delay = /Server requested (\d+(?:\.\d+)?)s retry delay/.exec(message)?.[1];
  return {
    ...(status ? { status: Number(status) } : {}),
    ...(delay ? { retryAfterMs: Number(delay) * 1000 } : {}),
  };
}

/** A compactor call that failed, with what the provider said about it. */
export class CompactorError extends Error implements ProviderFailure {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryAfterMs?: number,
    /** The summary model asked, as `provider/model` or an engine's own name for it. */
    readonly model?: string,
  ) {
    super(message);
    this.name = 'CompactorError';
  }
}

/** Status and Retry-After of any thrown value: a CompactorError's fields, or what its message gives away. */
export function failureOf(error: unknown): ProviderFailure {
  const parsed = parseFailure(error instanceof Error ? error.message : String(error));
  const own = (error ?? {}) as ProviderFailure;
  return {
    ...parsed,
    ...(typeof own.status === 'number' ? { status: own.status } : {}),
    ...(typeof own.retryAfterMs === 'number' ? { retryAfterMs: own.retryAfterMs } : {}),
  };
}

/** What callers head their message with, and the status in it, before the provider's own words or JSON body. */
const HEAD =
  /^(?:Compactor \([^()\n]{1,40}\): )?(?:api-error )?(?:Error: )?(?:API Error: )?(?:(\d{3})\b[:\s]*|[\w .-]{1,60} error \((\d{3})\): (?:\d{3}\b[:\s]*)?|unexpected status (\d{3})\b[^:{\n]{0,60}: )?/;
const text = (value: unknown) => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '');
const object = (value: unknown) => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {});
/**
 * The provider's answer inside an error message: its status, and from its JSON body the error's own codes, message and
 * OpenRouter's `limit_source`. Only these fields are read: an error can quote the user's message, which can say anything.
 */
function answerOf(message: string) {
  const trimmed = message.trim(),
    head = HEAD.exec(trimmed),
    rest = trimmed.slice(head?.[0].length ?? 0),
    status = Number(head?.[1] ?? head?.[2] ?? head?.[3]) || undefined;
  if (!rest.startsWith('{')) return { status, codes: [] as string[], says: rest, source: '' };
  // Words can follow the body on its line (Codex) or on the next (pi-ai).
  for (const json of [rest.slice(0, rest.lastIndexOf('}') + 1), rest.split('\n')[0]])
    try {
      const body = object(JSON.parse(json)),
        error = typeof body.error === 'object' && body.error !== null ? object(body.error) : body;
      return {
        status,
        codes: [error.type, error.code, object(error.details).error_code].map(text),
        // ChatGPT's Codex answers with `detail`, xAI with `error` as a string.
        says: text(error.message) || text(body.detail) || text(body.error),
        source: text(object(error.metadata).limit_source),
      };
    } catch {
      // Not the whole body, or cut short: the status still counts.
    }
  return { status, codes: [] as string[], says: '', source: '' };
}
/**
 * The providers' own codes for an account that cannot pay: no credits, or a spending limit reached. Anthropic, OpenAI,
 * Google, OpenCode Zen. A plan's usage window (`GoUsageLimitError`, `usage_limit_reached`) is not one: it resets by itself.
 */
const UNPAID_CODES = new Set([
  'billing_error',
  'enforced_spend_limit_reached',
  'insufficient_quota',
  'credit_balance_exhausted',
  'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'api_key_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
  'payment_required',
  'CreditsError',
  'MonthlyLimitError',
  'UserLimitError',
]);
/** OpenRouter's `limit_source` for credits, a key's limit and budgets. */
const UNPAID_SOURCES = new Set([
  'openrouter_credits',
  'openrouter_key_limit',
  'openrouter_guardrail_budget',
  'openrouter_workspace_budget',
]);
/** Fixed sentences of answers that carry no code of their own, matched only where the provider's words start. */
const UNPAID_WORDS = [
  /^Your credit balance is too low to access the Anthropic API\b/, // Anthropic: a 400 invalid_request_error
  /^You have reached your specified (?:workspace )?API usage limits\b/, // Anthropic: the account's own limit, also a 400
  /^Credit balance (?:is )?too low\b/, // Claude Code
  /^billing_error\b/, // Claude Code, a mod's completion
  /^Quota exceeded\. Check your plan and billing details\b/, // Codex, for OpenAI's insufficient_quota
  /^Your API (?:key|project|organization) has reached its spend limit\b/, // Codex
  /^(?:You're out of credits\. )?Your workspace is out of credits\b/, // Codex
  /^Your prepayment credits are depleted\b/, // Google
];
/** OpenRouter's 403 for a spent key limit or budget, before it sent `limit_source`. Other 403s are about access. */
const UNPAID_403 = /^[\w ]{1,40} limit exceeded \([\w ]{1,20} limit\)/i;
/** The providers' own codes for a model that is not there or not open to the account, whatever the status (400, 403, 404). */
const MISSING_CODES = new Set([
  'model_not_found', // OpenAI, and Codex with a 400 or 403 too
  'model_not_supported', // GitHub Copilot, a 400
  '1211', // Z.ai, a 400
]);
/** The same said in a fixed sentence, matched only where the provider's words start. */
const MISSING_WORDS = [
  /^\S{1,120} is not a valid model ID$/, // OpenRouter, a 400
  /^"?Model not found: /, // xAI
  /^The supported API model names are /, // DeepSeek, a 400
  /^modelCode: /, // Z.ai, its 1214
  /^(?:Validation error: )?The provided model identifier is invalid\b/, // Bedrock, a 400
  /^ResourceNotFoundException: /, // Bedrock's 404, which pi-ai words without the status
  /^The '[^'\n]{1,120}' model is not supported when using Codex with a ChatGPT account\b/, // Codex, a 400
  /^model_not_found\b/, // Claude Code, a mod's completion
  /^(?:Claude Code returned an error result: )?There's an issue with the selected model\b/, // Claude Code
  /^(?:invalid model selection \(--model "[^"\n]{1,120}"[^)\n]{0,120}\): )?model [^\n]{1,120} is not recognized\b/, // agy
  /^Compactor model unavailable: /, // pi's own model list no longer has it
];
/** The model or its endpoint is not there: 404 and 410 on a completion call say so too, whatever words come with them. */
function missing(error: unknown): boolean {
  const { status: own } = failureOf(error),
    { status, codes, says } = answerOf(error instanceof Error ? error.message : String(error)),
    is = own ?? status;
  return is === 404 || is === 410 || codes.some(code => MISSING_CODES.has(code)) || MISSING_WORDS.some(words => words.test(says));
}
/** What a person reads instead of the provider's answer; the callers add what to do and what happens next. */
export function modelMissing(error: unknown) {
  const model = error instanceof CompactorError ? error.model : undefined;
  return `The summary model${model ? ` ${model}` : ''} is not available: it was withdrawn or renamed, or this account has no access to it.`;
}
/** Why the account was not served, if that is what the answer says: no credits, or only too much at once. */
function unpaid(error: unknown): 'credits' | 'busy' | undefined {
  const { status: own } = failureOf(error),
    { status, codes, says, source } = answerOf(error instanceof Error ? error.message : String(error));
  // OpenRouter's 402 for credits held by requests still running: they are there again once those end.
  if (source === 'openrouter_in_flight_budget') return 'busy';
  if (
    own === 402 ||
    status === 402 ||
    UNPAID_SOURCES.has(source) ||
    codes.some(code => UNPAID_CODES.has(code)) ||
    UNPAID_WORDS.some(words => words.test(says)) ||
    ((own ?? status) === 403 && UNPAID_403.test(says))
  )
    return 'credits';
  return undefined;
}
/** What a person reads instead of the provider's answer; the callers add what happens next. */
export const OUT_OF_CREDITS =
  'Out of credits: the account that pays for these summaries has no credits left or has reached its spending limit.';

/**
 * How a failed compaction is retried. credits: the account cannot pay, whatever status the provider gives that (400,
 * 401, 402, 403 or 429), so the whole compactor holds and looks again slowly. no-model: the summary model is not there
 * (404, 410 or the provider's own words for it), so every node would fail: held in the same way. busy: the provider is overloaded, so the
 * whole compactor holds. transient: the
 * network, a 5xx or anything unrecognised, so the node is tried again later. permanent: the provider will refuse this
 * node however often it is sent (another 4xx, a Terms of Service block, a refusal), or the model gives no line for it.
 * 401, 403 and 408 are transient: a lapsed login or a timeout says nothing about the node, and every node would fail.
 */
export type FailureClass = 'credits' | 'no-model' | 'busy' | 'transient' | 'permanent';
const NOT_THE_NODE = new Set([401, 403, 408]);
/** A Terms of Service block or a refusal, with or without a status. */
export const REFUSED = /terms of service|usage polic|request was blocked|\brefusal\b|violat/i;
const INVALID = /invalid[_ ]request/i;
const NO_LINE = /^Compactor (returned|called)/;
export function classify(error: unknown): FailureClass {
  const { status } = failureOf(error),
    message = error instanceof Error ? error.message : String(error),
    account = unpaid(error);
  // First: Anthropic calls it an invalid request, which would otherwise count against the message.
  if (account) return account;
  // Before the rest too: OpenAI calls a missing model an invalid request.
  if (missing(error)) return 'no-model';
  if (status !== undefined && BUSY.has(status)) return 'busy';
  if (REFUSED.test(message) || INVALID.test(message) || NO_LINE.test(message)) return 'permanent';
  if (status !== undefined && status >= 400 && status < 500 && !NOT_THE_NODE.has(status)) return 'permanent';
  return 'transient';
}

/**
 * Why a permanent failure happened, from a fixed vocabulary that never quotes the error message, so it is safe in a
 * fallback line and in an escalation (a provider's error could echo what it refused).
 */
export function permanentReason(error: unknown) {
  const { status } = failureOf(error),
    message = error instanceof Error ? error.message : String(error);
  if (REFUSED.test(message)) return 'blocked by the provider';
  if (NO_LINE.test(message)) return 'no line from the model';
  if (status !== undefined) return `HTTP ${status}`;
  if (INVALID.test(message)) return 'invalid request';
  return 'refused';
}
