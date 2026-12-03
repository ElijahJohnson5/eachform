/**
 * Bundling of protocol schema references (integration report F3). A contract bundle embeds
 * self-contained host schemas (the runtime resolves no remote `$ref`), but the protocol's own
 * schemas reference each other (`common.schema.json#/$defs/opaqueId`). Hosts may register a
 * protocol schema as is, or `$ref` protocol definitions from their own schemas: the SDK copies
 * every referenced protocol definition, unchanged, into the schema's `$defs` and points the
 * reference at the copy. The result is deterministic (it depends only on the input and the
 * bundled protocol version; canonical JSON sorts the members) and validates exactly like the
 * protocol schema. Any other non-local reference is still refused.
 */

import { DOCUMENTS, SCHEMAS } from '@adaptive/protocol';
import type { DocumentName, DocumentTypes } from '@adaptive/protocol';

import { isJsonObject, toJsonData } from './json-data.ts';
import type { JsonObject, JsonValue } from './json-data.ts';
import type { TypedJsonSchema } from './schema.ts';

const PROTOCOL_SCHEMAS: ReadonlyMap<string, JsonObject> = new Map(
  SCHEMAS.map((schema) => {
    const copy = toJsonData(schema);
    if (!isJsonObject(copy)) throw new Error(`protocol schema ${schema.$id} is not an object`);
    return [schema.$id, copy];
  }),
);

/** `$defs` names the bundler creates or accepts in a reference: plain, pointer-safe. */
const DEF_NAME = /^[A-Za-z0-9_.@-]{1,128}$/;

/** Thrown for a reference the SDK cannot bundle; `compileSchema` turns it into a SchemaError. */
export class SchemaReferenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SchemaReferenceError';
  }
}

/**
 * A protocol schema by document name, typed with the protocol's generated type, e.g.
 * `protocolSchema('job.beforeComplete@1.0.0.input')` for a hook whose input is the protocol's
 * reference snapshot. Register it as it is: the SDK bundles its protocol references.
 */
export function protocolSchema<N extends DocumentName>(name: N): TypedJsonSchema<DocumentTypes[N]> {
  const schema = PROTOCOL_SCHEMAS.get(DOCUMENTS[name].schemaId);
  if (!schema) throw new TypeError(`unknown protocol document ${name}`);
  return structuredClone(schema);
}

/** The `$defs` name for a whole protocol document: its path without `.schema.json`. */
function documentDefName(id: string): string {
  const base = SCHEMAS[0]?.$id.replace(/[^/]*$/, '') ?? '';
  return id
    .slice(base.length)
    .replace(/\.schema\.json$/, '')
    .replaceAll('/', '.');
}

interface Target {
  readonly document: string;
  /** `undefined` for the whole document. */
  readonly def: string | undefined;
}

function parseTarget(ref: string, base: string | undefined, path: string): Target {
  const refused = new SchemaReferenceError(
    `${path}: ${JSON.stringify(ref).slice(0, 120)}: only local references (#...) and references to protocol schemas are allowed`,
  );
  let url: URL;
  try {
    url = base === undefined ? new URL(ref) : new URL(ref, base);
  } catch {
    throw refused;
  }
  const document = `${url.origin}${url.pathname}`;
  if (url.search || !PROTOCOL_SCHEMAS.has(document)) throw refused;
  const fragment = decodeURIComponent(url.hash.slice(1));
  if (fragment === '') return { document, def: undefined };
  const match = /^\/\$defs\/(.+)$/.exec(fragment);
  if (!match?.[1] || !DEF_NAME.test(match[1])) {
    throw new SchemaReferenceError(
      `${path}: only #/$defs/<name> fragments of protocol schemas are supported`,
    );
  }
  return { document, def: match[1] };
}

/**
 * Returns `schema` with every protocol reference bundled (see the module comment). A root `$id`
 * naming a protocol schema is dropped, since the bundled copy is no longer that document.
 *
 * @throws {SchemaReferenceError} for any other non-local reference, an unknown protocol definition, or
 *   a bundled definition whose name collides with one of the schema's own `$defs`
 */
export function bundleProtocolReferences(schema: JsonObject): JsonObject {
  const rootId = typeof schema['$id'] === 'string' ? schema['$id'] : undefined;
  const rootBase = rootId !== undefined && PROTOCOL_SCHEMAS.has(rootId) ? rootId : undefined;
  const { $defs: ownDefsValue, ...rest } = schema;
  const ownDefs = isJsonObject(ownDefsValue) ? ownDefsValue : {};
  if (ownDefsValue !== undefined && !isJsonObject(ownDefsValue)) {
    throw new SchemaReferenceError('/$defs: must be an object');
  }
  const bundled = new Map<string, { readonly source: string; value: JsonValue }>();

  /** The local name a protocol target is bundled under (copying it on first use). */
  const bundle = (target: Target, path: string): string => {
    if (target.document === rootBase && target.def !== undefined) {
      if (!Object.hasOwn(ownDefs, target.def)) {
        throw new SchemaReferenceError(`${path}: unknown definition ${target.def}`);
      }
      return target.def;
    }
    const source = `${target.document}#${target.def ?? ''}`;
    const name = target.def ?? documentDefName(target.document);
    const existing = bundled.get(name);
    if (existing) {
      if (existing.source !== source) {
        throw new SchemaReferenceError(`${path}: two protocol definitions are both named ${name}`);
      }
      return name;
    }
    if (Object.hasOwn(ownDefs, name)) {
      throw new SchemaReferenceError(
        `${path}: protocol definition ${name} collides with the schema's own $defs/${name}`,
      );
    }
    const document = PROTOCOL_SCHEMAS.get(target.document);
    const defs = document?.['$defs'];
    let value: JsonValue | undefined;
    if (target.def === undefined && document) {
      const { $id: _id, $schema: _dialect, $defs: innerDefs, ...body } = document;
      // A whole document: its own definitions are bundled one by one through its references.
      if (innerDefs !== undefined && !isJsonObject(innerDefs))
        throw new SchemaReferenceError(source);
      value = body;
    } else if (isJsonObject(defs) && target.def !== undefined && Object.hasOwn(defs, target.def)) {
      value = defs[target.def];
    }
    if (value === undefined)
      throw new SchemaReferenceError(`${path}: unknown protocol definition ${source}`);
    const entry = { source, value: null as JsonValue };
    bundled.set(name, entry); // before rewriting, so a cycle ends here
    entry.value = rewrite(value, target.document, false, source);
    return name;
  };

  /**
   * Rewrites references in `value`. `inRoot`: part of the host schema, whose local references
   * stay local; otherwise part of the protocol document `base`, whose local references are
   * bundled like remote ones.
   */
  const rewrite = (
    value: JsonValue,
    base: string | undefined,
    inRoot: boolean,
    path: string,
  ): JsonValue => {
    if (Array.isArray(value))
      return value.map((item, i) => rewrite(item, base, inRoot, `${path}/${i}`));
    if (!isJsonObject(value)) return value;
    const out: JsonObject = {};
    for (const [key, member] of Object.entries(value)) {
      const memberPath = `${path}/${key}`;
      if (key === '$dynamicRef' && typeof member === 'string' && !member.startsWith('#')) {
        throw new SchemaReferenceError(`${memberPath}: only local references (#...) are allowed`);
      }
      if (key === '$ref' && typeof member === 'string') {
        if (member.startsWith('#') && inRoot) {
          out[key] = member;
        } else {
          out[key] = `#/$defs/${bundle(parseTarget(member, base, memberPath), memberPath)}`;
        }
        continue;
      }
      if (member !== undefined) out[key] = rewrite(member, base, inRoot, memberPath);
    }
    return out;
  };

  const { $id: _rootId, ...body } = rest;
  const result = rewrite(rootBase === undefined ? rest : body, rootBase, true, '');
  const ownRewritten = rewrite(ownDefs, rootBase, true, '/$defs');
  if (!isJsonObject(result) || !isJsonObject(ownRewritten))
    throw new SchemaReferenceError('not an object');
  if (bundled.size === 0 && ownDefsValue === undefined) return result;
  const defs: JsonObject = { ...ownRewritten };
  for (const [name, entry] of bundled) defs[name] = entry.value;
  return { ...result, $defs: defs };
}
