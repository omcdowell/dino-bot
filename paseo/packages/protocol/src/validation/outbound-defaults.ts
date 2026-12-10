import type { z } from "zod";

/**
 * Applies what a zod parse would add to a parsed JSON value, in place, without validating anything
 * else: `.default()` / `.prefault()` leaves, and the few normalising subtrees (`.transform()`,
 * `z.preprocess`, `.catch()`), which run through zod itself. The phone uses it instead of a full
 * parse (R6): an older daemon at the COMPAT floor may omit a field the schema defaults or normalises,
 * and consumers rely on the result.
 *
 * Only paths that lead to a default or a normaliser are walked; other subtrees cost nothing.
 * Union branches are chosen the way a parse would see them: by their literal/enum fields.
 * `tests/validation/ws-outbound-envelope.test.ts` checks the result equals `schema.parse`.
 */
type Filler = (value: unknown) => unknown;

interface SchemaDef {
  type: string;
  innerType?: z.ZodType;
  shape?: Record<string, z.ZodType>;
  element?: z.ZodType;
  valueType?: z.ZodType;
  items?: z.ZodType[];
  rest?: z.ZodType | null;
  options?: z.ZodType[];
  left?: z.ZodType;
  right?: z.ZodType;
  in?: z.ZodType;
  getter?: () => z.ZodType;
  values?: unknown[];
  entries?: Record<string, unknown>;
  defaultValue?: unknown;
}

const fillers = new WeakMap<object, Filler | null>();

function defOf(schema: z.ZodType): SchemaDef {
  return (schema as unknown as { _zod: { def: SchemaDef } })._zod.def;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function freshDefault(def: SchemaDef): unknown {
  const value = def.defaultValue;
  return typeof value === "object" && value !== null ? JSON.parse(JSON.stringify(value)) : value;
}

/** The filler for a schema, or null when no default sits anywhere below it. */
export function defaultsFiller(schema: z.ZodType): Filler | null {
  const cached = fillers.get(schema);
  if (cached !== undefined) return cached;
  // Cycle guard (z.lazy): a recursive reference sees "no defaults" while it is being built.
  fillers.set(schema, null);
  const built = buildFiller(schema);
  fillers.set(schema, built);
  return built;
}

function buildFiller(schema: z.ZodType): Filler | null {
  const def = defOf(schema);
  switch (def.type) {
    case "default":
      return defaultLeaf(def, false);
    case "prefault":
      return defaultLeaf(def, true);
    case "optional":
      return optionalFiller(def);
    case "nullable":
    case "readonly":
    case "nonoptional":
      return wrapNonNull(defaultsFiller(def.innerType as z.ZodType));
    case "object":
      return objectFiller(def);
    case "array":
      return arrayFiller(defaultsFiller(def.element as z.ZodType));
    case "record":
      return recordFiller(defaultsFiller(def.valueType as z.ZodType));
    case "tuple":
      return tupleFiller(def);
    case "union":
      return unionFiller(def.options ?? []);
    case "intersection":
      return chain(defaultsFiller(def.left as z.ZodType), defaultsFiller(def.right as z.ZodType));
    case "pipe":
    case "transform":
    case "catch":
      // A normalising schema (transform, preprocess, catch): run zod on this subtree only.
      return subtreeParse(schema);
    case "lazy":
      return defaultsFiller((def.getter as () => z.ZodType)());
    default:
      return null;
  }
}

function subtreeParse(schema: z.ZodType): Filler {
  return (value) => {
    const result = schema.safeParse(value);
    return result.success ? result.data : value;
  };
}

function defaultLeaf(def: SchemaDef, parseDefault: boolean): Filler {
  const inner = defaultsFiller(def.innerType as z.ZodType);
  return (value) => {
    if (value === undefined) {
      // .default() returns its value as is; .prefault() runs it through the inner schema.
      const fresh = freshDefault(def);
      return parseDefault && inner ? inner(fresh) : fresh;
    }
    return inner ? inner(value) : value;
  };
}

function optionalFiller(def: SchemaDef): Filler | null {
  const innerSchema = def.innerType as z.ZodType;
  const inner = defaultsFiller(innerSchema);
  if (!inner) return null;
  const innerType = defOf(innerSchema).type;
  // zod: .default(x).optional() still substitutes x for absence; other optionals keep undefined.
  const substitutes = innerType === "default" || innerType === "prefault";
  return (value) => (value === undefined && !substitutes ? value : inner(value));
}

function wrapNonNull(inner: Filler | null): Filler | null {
  if (!inner) return null;
  return (value) => (value === null || value === undefined ? value : inner(value));
}

function objectFiller(def: SchemaDef): Filler | null {
  const entries: Array<[string, Filler]> = [];
  for (const [key, field] of Object.entries(def.shape ?? {})) {
    const filler = defaultsFiller(field);
    if (filler) entries.push([key, filler]);
  }
  if (entries.length === 0) return null;
  return (value) => {
    if (!isRecord(value)) return value;
    for (const [key, filler] of entries) {
      const current = value[key];
      const next = filler(current);
      if (next !== current) value[key] = next;
    }
    return value;
  };
}

function arrayFiller(inner: Filler | null): Filler | null {
  if (!inner) return null;
  return (value) => {
    if (!Array.isArray(value)) return value;
    for (let index = 0; index < value.length; index += 1) value[index] = inner(value[index]);
    return value;
  };
}

function recordFiller(inner: Filler | null): Filler | null {
  if (!inner) return null;
  return (value) => {
    if (!isRecord(value)) return value;
    for (const key of Object.keys(value)) value[key] = inner(value[key]);
    return value;
  };
}

function tupleFiller(def: SchemaDef): Filler | null {
  const items = (def.items ?? []).map((item) => defaultsFiller(item));
  const rest = def.rest ? defaultsFiller(def.rest) : null;
  if (!rest && items.every((item) => item === null)) return null;
  return (value) => {
    if (!Array.isArray(value)) return value;
    for (let index = 0; index < value.length; index += 1) {
      const filler = index < items.length ? items[index] : rest;
      if (filler) value[index] = filler(value[index]);
    }
    return value;
  };
}

function chain(first: Filler | null, second: Filler | null): Filler | null {
  if (!first) return second;
  if (!second) return first;
  return (value) => second(first(value));
}

/** The schema a value is first checked against: a pipe (transform) checks its input side. */
function inputSide(schema: z.ZodType): z.ZodType {
  let current = schema;
  while (defOf(current).type === "pipe") current = defOf(current).in as z.ZodType;
  return current;
}

/** The literal/enum fields of an object branch: what tells union branches apart. */
function branchTags(option: z.ZodType): Array<[string, Set<unknown>]> {
  const def = defOf(inputSide(option));
  if (def.type !== "object") return [];
  const tags: Array<[string, Set<unknown>]> = [];
  for (const [key, field] of Object.entries(def.shape ?? {})) {
    const fieldDef = defOf(field);
    if (fieldDef.type === "literal") tags.push([key, new Set(fieldDef.values ?? [])]);
    else if (fieldDef.type === "enum")
      tags.push([key, new Set(Object.values(fieldDef.entries ?? {}))]);
  }
  return tags;
}

function unionFiller(options: z.ZodType[]): Filler | null {
  const branches = options.map((option) => ({
    tags: branchTags(option),
    kind: defOf(inputSide(option)).type,
    filler: defaultsFiller(option),
  }));
  if (branches.every((branch) => branch.filler === null)) return null;
  return (value) => {
    // First branch whose tags all match, as the parse's first-success rule would pick for a valid
    // message. Untagged object branches match any object; a non-object value matches nothing here.
    for (const branch of branches) {
      if (branch.kind === "object" && !isRecord(value)) continue;
      if (branch.kind === "array" && !Array.isArray(value)) continue;
      if (branch.kind !== "object" && branch.kind !== "array" && typeof value === "object")
        continue;
      const record = isRecord(value) ? value : null;
      const matches = branch.tags.every(
        ([key, allowed]) => record !== null && allowed.has(record[key]),
      );
      if (!matches) continue;
      return branch.filler ? branch.filler(value) : value;
    }
    return value;
  };
}
