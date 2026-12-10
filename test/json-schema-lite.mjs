// The part of JSON Schema (draft 2020-12) that docs/schemas/*.schema.json use: type, const, enum,
// required, properties, additionalProperties: false, items, minimum, allOf with if/then and
// format: date-time. The root has no dependencies, so the tests check the data files with this.
// Returns a list of errors ("" path is the document itself); empty means valid.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const SCHEMAS = join(import.meta.dirname, "..", "docs", "schemas");
export const loadSchema = (name) => JSON.parse(readFileSync(join(SCHEMAS, `${name}.schema.json`), "utf8"));

const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
const isType = (v, t) => t === typeOf(v) || (t === "number" && typeof v === "number" && Number.isFinite(v));
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export function validate(schema, value, at = "") {
  const errors = [];
  const fail = (msg) => errors.push(`${at || "(root)"}: ${msg}`);
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => isType(value, t))) {
      fail(`is ${typeOf(value)}, not ${types.join(" or ")}`);
      return errors;
    }
  }
  if ("const" in schema && JSON.stringify(value) !== JSON.stringify(schema.const)) fail(`is not ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) fail(`${JSON.stringify(value)} is not one of ${schema.enum.join(", ")}`);
  if (typeof schema.minimum === "number" && typeof value === "number" && value < schema.minimum) fail(`is below ${schema.minimum}`);
  if (schema.format === "date-time" && typeof value === "string" && !DATE_TIME.test(value)) fail(`is not an ISO 8601 date-time`);
  if (typeOf(value) === "object") {
    for (const k of schema.required ?? []) if (!(k in value)) fail(`misses ${k}`);
    for (const [k, v] of Object.entries(value)) {
      const sub = schema.properties?.[k];
      if (sub) errors.push(...validate(sub, v, `${at}.${k}`));
      else if (schema.additionalProperties === false) fail(`has unknown field ${k}`);
    }
  }
  if (Array.isArray(value) && schema.items) value.forEach((v, i) => errors.push(...validate(schema.items, v, `${at}[${i}]`)));
  for (const part of schema.allOf ?? []) {
    if (part.if && validate(part.if, value, at).length === 0) {
      if (part.then) errors.push(...validate(part.then, value, at));
    } else if (!part.if) errors.push(...validate(part, value, at));
  }
  return errors;
}
