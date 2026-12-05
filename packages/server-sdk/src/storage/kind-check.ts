// Record body checks for field kinds (ADR-0035) that JSON Schema cannot state without a regular
// expression (which the record subset forbids): a `date` is a calendar day, a `dateTime` a UTC
// instant in the one stored form. Money (an integer) and references (a string, checked against
// the host when submitted) need nothing beyond the record schema.

import { storedKindProblem } from '@eachform/protocol/values';

import type { JsonObject } from '../json-data.ts';

/** Deepest nesting walked; deeper bodies were refused by size and depth checks before. */
const MAX_DEPTH = 32;

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(record: Readonly<Record<string, unknown>>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** `/path message` details for every kinded value of `value` that does not fit `schema`. */
function walk(schema: unknown, value: unknown, path: string, depth: number, out: string[]): void {
  if (depth > MAX_DEPTH || !isObject(schema)) return;
  const problem = value === undefined ? undefined : storedKindProblem(schema, value);
  if (problem !== undefined) {
    out.push(`${path || '/'} ${problem}`);
    return;
  }
  const properties = own(schema, 'properties');
  if (isObject(properties) && isObject(value)) {
    for (const [name, child] of Object.entries(properties)) {
      if (Object.hasOwn(value, name)) walk(child, value[name], `${path}/${name}`, depth + 1, out);
    }
  }
  const items = own(schema, 'items');
  if (items !== undefined && Array.isArray(value)) {
    value.forEach((item: unknown, i) => walk(items, item, `${path}/${i}`, depth + 1, out));
  }
}

/** Kind problems of a body already valid against its record schema; `undefined` when none. */
export function kindProblems(record: JsonObject, body: JsonObject): string[] | undefined {
  const out: string[] = [];
  walk(record, body, '', 0, out);
  return out.length > 0 ? out.slice(0, 5) : undefined;
}
