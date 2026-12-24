/**
 * "The newest Sonnet" as a compactor: `anthropic/claude-sonnet`, a name without a version. It is what Claude Code's
 * `sonnet` pick already became in a profile, so older versions read it too. It is resolved to an exact id only when a
 * summary runs, from the models the host can see (the bots plugin's server/cc/latest-sonnet.ts; pi's own list in
 * compactor.ts), never through Claude Code's alias, which lags behind a release.
 */
export const NEWEST_SONNET = 'claude-sonnet';
/** The newest Sonnet when this version was built: used when no list was ever read. */
export const BUILTIN_SONNET = 'claude-sonnet-5-6';

export const isNewestSonnet = (c: { provider: string; model: string }) => c.provider === 'anthropic' && c.model === NEWEST_SONNET;

/** `claude-sonnet-<major>[-<minor>][-<yyyymmdd>]` and nothing else: no preview, no alias, no other family. */
const ID = /^claude-sonnet-(\d{1,3})(?:-(\d{1,3}))?(?:-(\d{8}))?$/;

/** `claude-sonnet-5-6` as "5.6"; null for anything that is not an exact Sonnet. */
export function sonnetVersion(id: string): string | null {
  const m = ID.exec(id);
  return m ? (m[2] === undefined ? m[1]! : `${m[1]}.${m[2]}`) : null;
}

/** A model as a list gives it: the Models API's fields, and `line`, which some proxies add. */
export interface ListedModel {
  id: string;
  display_name?: string;
  created_at?: string;
  line?: string;
}

/** The exact Sonnet ids of a list, newest version first. */
export function newestSonnets(models: readonly ListedModel[]): string[] {
  const found = models.flatMap(m => {
    const v = ID.exec(m.id);
    if (!v || (typeof m.line === 'string' && m.line && m.line !== 'sonnet')) return [];
    if (/preview|beta|experimental/i.test(m.display_name ?? '')) return [];
    return [{ id: m.id, major: Number(v[1]), minor: Number(v[2] ?? 0), dated: v[3] ? 1 : 0, at: Date.parse(m.created_at ?? '') || 0 }];
  });
  found.sort((a, b) => b.major - a.major || b.minor - a.minor || a.dated - b.dated || b.at - a.at);
  return [...new Set(found.map(f => f.id))];
}

/** Failures another model would meet too: the sign-in, a limit, money, a prompt that is too long. */
const NOT_THE_MODEL = /log ?in|oauth|authenticat|api key|credit|billing|limit|quota|too long|overloaded/i;
/**
 * A provider's answer that this model cannot be had, or not the way it was asked (a new model can refuse a parameter
 * its predecessor took), so that the previous one is worth a try.
 */
export function isModelRefusal(error: string): boolean {
  if (/\bmodel_not_found\b|issue with the selected model/i.test(error)) return true;
  if (NOT_THE_MODEL.test(error)) return false;
  return /\b(?:400|403|404)\b|invalid_request_error|permission_error|not_found_error/.test(error);
}

const REST_MS = 60 * 60_000;

/**
 * Asks the models in order until one is not refused. A refused model rests an hour once another one has answered (all
 * refused: it was not the model). Any other failure is thrown as it is.
 */
export function newestFirst(now: () => number = Date.now) {
  const until = new Map<string, number>();
  return async <T>(models: readonly string[], ask: (model: string) => Promise<T>): Promise<T> => {
    const awake = models.filter(m => (until.get(m) ?? 0) <= now());
    const refused: string[] = [];
    let first: unknown;
    for (const model of awake.length ? awake : models) {
      try {
        const answer = await ask(model);
        for (const m of refused) until.set(m, now() + REST_MS);
        return answer;
      } catch (error) {
        if (!isModelRefusal(error instanceof Error ? error.message : String(error))) throw error;
        first ??= error;
        refused.push(model);
      }
    }
    throw first ?? new Error('No Sonnet is known.');
  };
}
