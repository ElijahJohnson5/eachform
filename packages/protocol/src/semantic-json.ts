// JSON object helpers shared by the semantic checks.

export type JsonObject = Readonly<Record<string, unknown>>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function object(value: unknown, key: string): JsonObject {
  const member = isObject(value) ? value[key] : undefined;
  if (!isObject(member)) throw new Error(`missing object \`${key}\``);
  return member;
}

export function has(record: JsonObject, key: unknown): boolean {
  return typeof key === 'string' && Object.hasOwn(record, key);
}
