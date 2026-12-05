/** Plain JSON copies of engine values for the relay and the control plane. */

import type { JsonObject } from '@eachform/server';

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A JSON copy of `value` (an object: plans, batches, reply bodies). Throws on anything else. */
export function jsonObject(value: object): JsonObject {
  const copy: unknown = JSON.parse(JSON.stringify(value));
  if (!isObject(copy)) throw new TypeError('authoring: not a JSON object');
  return copy;
}
