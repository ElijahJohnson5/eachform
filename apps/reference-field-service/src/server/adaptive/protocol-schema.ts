import { SCHEMAS, SCHEMA_BASE_URI } from '@adaptive/protocol';
import type { JsonSchemaObject } from '@adaptive/server';

const COMMON_REF = '../common.schema.json#/$defs/';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The protocol's reference schema `protocol/schemas/<file>`, made self-contained for the
 * contract: `@adaptive/server` only accepts local `#…` references, while the shared protocol
 * schema points into `common.schema.json`. Those definitions are copied into `$defs` unchanged;
 * `$id` is dropped so the copy doesn't claim to be the protocol document.
 */
export function selfContainedProtocolSchema(file: string): JsonSchemaObject {
  const schema = SCHEMAS.find((s) => s.$id === `${SCHEMA_BASE_URI}${file}`);
  const common = SCHEMAS.find((s) => s.$id === `${SCHEMA_BASE_URI}common.schema.json`)?.['$defs'];
  if (schema === undefined || !isObject(common)) throw new Error(`protocol schema ${file} missing`);
  const defs: Record<string, unknown> = {};
  const rewrite = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(rewrite);
    if (!isObject(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [key, member] of Object.entries(value)) {
      if (key === '$ref' && typeof member === 'string' && member.startsWith(COMMON_REF)) {
        const name = member.slice(COMMON_REF.length);
        if (!(name in common)) throw new Error(`${file}: unknown common definition ${name}`);
        defs[name] = common[name];
        out[key] = `#/$defs/${name}`;
      } else {
        out[key] = rewrite(member);
      }
    }
    return out;
  };
  const { $id: _id, $defs: ownDefs, ...rest } = schema;
  const body = rewrite(rest);
  const own = rewrite(ownDefs ?? {});
  if (!isObject(body) || !isObject(own)) throw new Error(`protocol schema ${file} is malformed`);
  return { ...body, $defs: { ...own, ...defs } };
}
