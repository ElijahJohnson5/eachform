/**
 * What the plan checker's per-concern modules share (`check.ts` runs them in order): the
 * {@link CheckContext} of one check, the {@link PageScope} of one page, and small helpers.
 */

import type {
  CapabilityCatalog,
  ContractBundle,
  FeaturePlan,
  StorageSupport,
  SurfaceStorage,
} from '@eachform/protocol';

import type { JsonType } from './schema-types.ts';
import { allowedValues, fits, literalType, typesOf } from './schema-types.ts';

/** Records one diagnostic (`check.ts` keeps them in the order reported). */
export type Report = (
  code: string,
  pointer: string,
  message: string,
  alternative: string,
  severity?: 'error' | 'warning',
) => void;

export type Capability = NonNullable<CapabilityCatalog['capabilities'][string]>;

type PlanCollections = NonNullable<FeaturePlan['collections']>;

/** Names as a readable list: `` `a`, `b` ``, or `(none)`. */
export const list = (names: readonly string[]): string =>
  names.length === 0 ? '(none)' : names.map((name) => `\`${name}\``).join(', ');

/** Escapes one JSON Pointer segment. */
export function pointerSegment(segment: string): string {
  return segment.replaceAll('~', '~0').replaceAll('/', '~1');
}

/** Everything the checks of one schema-valid plan share. */
export interface CheckContext {
  readonly catalog: CapabilityCatalog;
  readonly contract: ContractBundle;
  readonly plan: FeaturePlan;
  readonly report: Report;
  /** The catalog's storage section (catalog version 2), if any. */
  readonly storage: StorageSupport | undefined;
  /** The plan's own collections (ADR-0016), and their names sorted. */
  readonly collections: PlanCollections;
  readonly collectionNames: readonly string[];
  /** Collections some view uses (filled while the pages are checked). */
  readonly usedCollections: Set<string>;
  /** Each permission a used capability needs, with where it is first needed. */
  readonly needed: ReadonlyMap<string, string>;
  /** Records that the plan needs `permission`, first at `pointer`. */
  readonly need: (permission: string, pointer: string) => void;
  readonly capability: (id: string) => Capability | undefined;
  /** The authorable capabilities of a kind, by name, sorted. */
  readonly authorable: (kind: string) => string[];
  /** Why a capability is not authorable, as a message suffix. */
  readonly reasonFor: (id: string) => string;
  /** A capability's context, input or output schema. */
  readonly schemaOf: (c: Capability | undefined, role: 'context' | 'input' | 'output') => unknown;
}

/** The context of one check of a schema-valid `plan`. */
export function checkContext(
  catalog: CapabilityCatalog,
  contract: ContractBundle,
  plan: FeaturePlan,
  report: Report,
): CheckContext {
  const needed = new Map<string, string>();
  const collections = plan.collections ?? {};
  return {
    catalog,
    contract,
    plan,
    report,
    storage: catalog.catalogVersion === 2 ? catalog.storage : undefined,
    collections,
    collectionNames: Object.keys(collections).toSorted(),
    usedCollections: new Set<string>(),
    needed,
    need: (permission, pointer) => {
      if (!needed.has(permission)) needed.set(permission, pointer);
    },
    capability: (id) => catalog.capabilities[id],
    authorable: (kind) =>
      Object.values(catalog.capabilities)
        .filter((c): c is Capability => c !== undefined && c.kind === kind && c.authorable)
        .map((c) => c.name)
        .toSorted(),
    reasonFor: (id) => {
      const why = catalog.diagnostics.find((d) => d.capability === id && d.severity === 'warning');
      return why ? `: ${why.message}` : ' (the host has not offered it to feature authoring)';
    },
    schemaOf: (c, role) => {
      const key = c?.schemas[role];
      return key === undefined ? undefined : catalog.schemas[key];
    },
  };
}

/** What the checks of one page's views share. */
export interface PageScope {
  readonly pageId: string;
  readonly pointer: string;
  readonly surface: string;
  readonly surfaceAuthorable: boolean;
  readonly contextSchema: unknown;
  readonly contextFields: readonly string[];
  /** The surface's storage support (catalog version 2), if any. */
  readonly support: SurfaceStorage | undefined;
  readonly storage: StorageSupport | undefined;
  /** Whether any view reads the route context (a navigation entry opens the page without it). */
  usesContext: boolean;
}

/** The value types that display as text. */
export const SCALARS: ReadonlySet<string> = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'null',
]);

/** Types a displayed or bound value may have, when known. */
export type ValueTypes = ReadonlySet<JsonType> | undefined;

/** A literal against the schema it is bound into. */
export function checkLiteral(
  value: unknown,
  target: unknown,
  root: unknown,
  at: string,
  what: string,
  report: Report,
): void {
  const types = typesOf(target, root);
  if (!fits(literalType(value), types)) {
    report(
      'plan.binding.type_mismatch',
      at,
      `${what} takes ${[...(types ?? [])].join(' or ')}, not ${[...literalType(value)].join('')}`,
      `Bind a ${[...(types ?? [])].join(' or ')} literal.`,
    );
    return;
  }
  const allowed = allowedValues(target, root);
  if (allowed && !allowed.some((candidate) => candidate === value)) {
    report(
      'plan.binding.type_mismatch',
      at,
      `${what} is not one of its allowed values`,
      `Use one of: ${allowed.map((v) => JSON.stringify(v)).join(', ')}.`,
    );
  }
}
