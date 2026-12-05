/**
 * The FeaturePlan schema as one self-contained document for an author or an authoring model
 * (ADR-0023): every definition the plan schema refers to in another protocol schema
 * (`common.schema.json`, `feature-storage.schema.json`, …) is copied into its `$defs`, so the
 * document has no external `$ref` and no `$id` to resolve. Internal references stay references
 * (`#/$defs/…`): a recursive definition (conditions nest) cannot be expanded in place.
 *
 * The bundle is derived from the protocol's own schemas at run time, never maintained by hand, and
 * it validates exactly the documents the protocol schema does (tested against the protocol
 * validator on the reference plans and every plan fixture).
 */

import { SCHEMAS, SCHEMA_BASE_URI, digestJson } from '@eachform/protocol';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const PLAN_FILE = 'feature-plan.schema.json';

function schemaFile(file: string): Record<string, Json> {
  const found = SCHEMAS.find((schema) => schema['$id'] === `${SCHEMA_BASE_URI}${file}`);
  if (!found) throw new Error(`protocol schema ${file} is unavailable`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- generated JSON documents
  return found as unknown as Record<string, Json>;
}

/** `common.schema.json` → `common`: the prefix of definitions copied from that file. */
const prefixOf = (file: string): string => file.replace(/\.schema\.json$/, '');

/** A self-contained schema and its canonical digest. */
export interface BundledSchema {
  readonly schema: Readonly<Record<string, unknown>>;
  readonly digest: string;
}

let bundled: BundledSchema | undefined;

/** The self-contained FeaturePlan schema (computed once). */
export function selfContainedPlanSchema(): BundledSchema {
  bundled ??= bundle();
  return bundled;
}

function bundle(): BundledSchema {
  const root = schemaFile(PLAN_FILE);
  const defs: Record<string, Json> = {};
  const pending: [file: string, name: string][] = [];

  /** Rewrites one `$ref` found in `file` to a local reference, queueing what it needs. */
  const local = (file: string, ref: string): string => {
    const [target = '', fragment = ''] = ref.split('#');
    const targetFile = target === '' ? file : target;
    const match = /^\/\$defs\/([A-Za-z0-9_]+)((?:\/[A-Za-z0-9_$]+)*)$/.exec(fragment);
    if (!match?.[1]) throw new Error(`unsupported $ref ${ref} in ${file}`);
    const name = match[1];
    const rest = match[2] ?? '';
    if (targetFile === PLAN_FILE) return `#/$defs/${name}${rest}`;
    const key = `${prefixOf(targetFile)}.${name}`;
    if (!(key in defs)) {
      defs[key] = null;
      pending.push([targetFile, name]);
    }
    return `#/$defs/${key}${rest}`;
  };

  const rewrite = (file: string, value: Json): Json => {
    if (Array.isArray(value)) return value.map((item) => rewrite(file, item));
    if (value === null || typeof value !== 'object') return value;
    const out: Record<string, Json> = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === '$id' || key === '$schema') continue;
      out[key] =
        key === '$ref' && typeof item === 'string' ? local(file, item) : rewrite(file, item);
    }
    return out;
  };

  const document = rewrite(PLAN_FILE, root);
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    throw new Error('the plan schema is not an object');
  }
  while (pending.length > 0) {
    const next = pending.shift();
    if (!next) break;
    const [file, name] = next;
    const source = schemaFile(file)['$defs'];
    const definition =
      source && typeof source === 'object' && !Array.isArray(source) ? source[name] : undefined;
    if (definition === undefined) throw new Error(`${file} has no definition ${name}`);
    defs[`${prefixOf(file)}.${name}`] = rewrite(file, definition);
  }
  const ownDefs = document['$defs'];
  const schema: Record<string, Json> = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    ...document,
    $defs: {
      ...(ownDefs && typeof ownDefs === 'object' && !Array.isArray(ownDefs) ? ownDefs : {}),
      ...Object.fromEntries(Object.entries(defs).toSorted(([a], [b]) => (a < b ? -1 : 1))),
    },
  };
  return { schema, digest: digestJson(schema) };
}
