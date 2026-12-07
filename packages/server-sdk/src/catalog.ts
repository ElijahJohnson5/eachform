/**
 * The Capability Catalog (M2 slice 3, ADR-0015): what this host offers to feature authoring,
 * derived from the registrations and the exported contract, plus provider metadata only where it
 * cannot be inferred (`catalog: { authorable, meaning, relationships }` on a registration).
 *
 * The catalog describes authority and never confers it: it holds names, versions, descriptions,
 * permissions, the contract's schemas and known relationships, never resolvers, credentials,
 * endpoints or live data. It is versioned separately from the contract (`catalogVersion`), refers
 * to the contract by digest and has its own canonical digest, which a feature plan pins.
 *
 * A capability is `authorable` only when the provider opted it in, its permissions are known (a
 * non-empty list, for resources and actions) and its schemas converted without warnings (their
 * meaning is what the schema says). Components are never authorable; guard hooks need no
 * permission (a guard only denies; ADR-0022), and neither does a surface of its own (a slot, page
 * surface or menu: what is placed on it carries the permissions of what it reads and calls). Every capability left out of the authorable surface gets a diagnostic with a
 * fix; the provider never has to guess why.
 */

import {
  SCHEMAS,
  canonicalBytes,
  canonicalize,
  digestBytes,
  parseDocument,
} from '@eachform/protocol';
import type {
  AccessClass,
  CapabilityCatalog,
  CatalogDiagnostic,
  CapabilityRelationship,
  Digest,
  StorageSupport,
  SurfaceStorage,
} from '@eachform/protocol';

import { catalogEffect } from './catalog-effect.ts';
import { catalogMenu } from './catalog-menu.ts';
import type { CatalogMenu } from './catalog-menu.ts';
import { capabilityRoles, catalogRoles } from './catalog-roles.ts';
import type { ContractSources, ExportedContract } from './contract.ts';
import { schemaKey } from './contract.ts';
import type {
  CatalogOptions,
  CatalogRelationship,
  RegisteredAccessClass,
  RegistrationWarning,
} from './registry.ts';

/**
 * Catalog format version written by this SDK. Version 2 (ADR-0016) adds `storage`: the view
 * kinds, editable field types and bounds of feature-owned collections, and per page surface its
 * record context field and access classes.
 */
export const CATALOG_VERSION = 2;

/**
 * Node types a renderer may not use on a page: buttons (page forms write records through the
 * page submit route and never trigger host actions) and region layout nodes (ADR-0031).
 */
const NON_PAGE_NODES: ReadonlySet<string> = new Set(['button', 'columns', 'hostBlock']);

/** What the plan compiler supports for feature-owned collections (catalog `storage`). */
export const STORAGE_SUPPORT = {
  viewKinds: ['action', 'board', 'create', 'detail', 'edit', 'list', 'summary'],
  // The field kinds of ADR-0035 after the plain JSON types.
  fieldTypes: [
    'boolean',
    'enum',
    'integer',
    'number',
    'string',
    'date',
    'dateTime',
    'longText',
    'money',
    'reference',
  ],
  // ADR-0037: this SDK evaluates conditions and computed values (renderer and submit checks).
  expressions: ['conditions', 'computed'],
  limits: {
    collections: 16,
    fieldsPerCollection: 64,
    indexes: 4,
    maxRecordBytes: 65_536,
    maxRecordsPerTenant: 1_000_000,
    listLimit: 50,
    whereFields: 2,
    viewsPerPage: 4,
    formsPerPage: 4,
    textLength: 500,
    summaryTiles: 6,
    summaryGroups: 2,
    summaryGroupTop: 12,
    boardColumns: 12,
    boardMoves: 12,
    boardCardFields: 5,
  },
} as const;

type Capability = NonNullable<CapabilityCatalog['capabilities'][string]>;
type Kind = Capability['kind'];

/** Result of {@link exportCatalog}. */
export interface ExportedCatalog {
  /** The validated `capability-catalog` document. */
  readonly catalog: CapabilityCatalog;
  /** RFC 8785 canonical JSON text of `catalog`; `digest` is over its UTF-8 bytes. */
  readonly canonicalJson: string;
  readonly digest: Digest;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `value[key]` when `value` is an object, else `undefined`. */
function member(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

/** Every node type of the protocol UI tree, from the `ui-tree` schema's node definitions. */
function rendererNodes(): string[] {
  const tree = SCHEMAS.find((schema) => schema['$id'].endsWith('/ui-tree.schema.json'));
  const defs = member(tree, '$defs');
  const variants = member(member(defs, 'node'), 'oneOf');
  const types = new Set<string>();
  for (const variant of Array.isArray(variants) ? variants : []) {
    const ref = member(variant, '$ref');
    const name = typeof ref === 'string' ? ref.replace('#/$defs/', '') : '';
    const type = member(member(member(member(defs, name), 'properties'), 'type'), 'const');
    if (typeof type === 'string') types.add(type);
  }
  return [...types];
}

/** Whether `pointer` (e.g. `/items/id`) names a property path through `schema`. */
function pointsInto(schema: unknown, pointer: string): boolean {
  let current: unknown = schema;
  for (const segment of pointer.split('/').slice(1)) {
    if (!isRecord(current)) return false;
    const properties =
      current['type'] === 'array' ? member(current['items'], 'properties') : current['properties'];
    if (!isRecord(properties) || !Object.hasOwn(properties, segment)) return false;
    current = properties[segment];
  }
  return true;
}

interface Entry {
  readonly kind: Kind;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly permissions: readonly string[];
  readonly schemas: Readonly<Record<string, string>>;
  readonly relationships: readonly CapabilityRelationship[];
  readonly catalog: CatalogOptions | undefined;
  /** The registration kind and name its schema warnings are filed under. */
  readonly warningsOf?: { readonly kind: RegistrationWarning['kind']; readonly name: string };
  /**
   * Whether plans can use this capability (components: never; slots: replaceable regions, and
   * slots with access classes for panels).
   */
  readonly plannable: boolean;
  /** Short name people read (regions, menus and blocks). */
  readonly label?: string | undefined;
  /** A host menu's entries for the catalog (ADR-0041). */
  readonly menu?: CatalogMenu | undefined;
}

/** A surface's resource and action allowlists, as relationships. */
function allowlists(
  resources: ReadonlySet<string>,
  actions: ReadonlySet<string>,
): CapabilityRelationship[] {
  return [
    ...[...resources].map((name) => ({ type: 'reads' as const, target: `resource:${name}` })),
    ...[...actions].map((name) => ({ type: 'triggers' as const, target: `action:${name}` })),
  ];
}

const fix = (kind: string, name: string, what: string): string =>
  `In the ${kind} ${name} registration, ${what}.`;

/**
 * Builds and validates the catalog for `contract` (the export of the same sources). Never
 * throws for provider metadata problems: they become diagnostics.
 *
 * @throws {ProtocolError} if the catalog is invalid (a bug: every input was validated)
 */
export function exportCatalog(
  sources: ContractSources,
  contract: ExportedContract,
): ExportedCatalog {
  const entries: Entry[] = [];
  for (const slot of sources.slots.values()) {
    // A replaceable region (ADR-0031) places its blocks and is what a plan's `regions` reshape.
    const places = (slot.region?.blocks ?? []).map((block) => ({
      type: 'places' as const,
      target: `component:${block}`,
    }));
    entries.push({
      kind: 'slot',
      name: slot.name,
      version: slot.version,
      description: slot.description,
      permissions: slot.permissions,
      schemas: { context: schemaKey('slot', slot.name, 'context') },
      relationships: [...allowlists(slot.resources, slot.actions), ...places],
      catalog: slot.catalog,
      warningsOf: { kind: 'slot', name: slot.name },
      // A plan may place a panel in a slot whose panels reach their records through access
      // classes (lists anchored to the slot context); a slot with only a record rule keyed by
      // feature id can never admit a new feature's collections. A replaceable region takes a
      // layout (ADR-0031).
      // A host menu takes a profile (ADR-0041).
      plannable:
        slot.region !== undefined || slot.menu !== undefined || (slot.accessClasses?.size ?? 0) > 0,
      label: slot.region?.label ?? slot.menu?.label,
      menu: slot.menu === undefined ? undefined : catalogMenu(slot.menu),
    });
  }
  for (const surface of sources.pageSurfaces?.values() ?? []) {
    entries.push({
      kind: 'pageSurface',
      name: surface.name,
      version: surface.version,
      description: surface.description,
      permissions: surface.permissions,
      schemas: { context: schemaKey('pageSurface', surface.name, 'context') },
      relationships: allowlists(surface.slot.resources, surface.slot.actions),
      catalog: surface.catalog,
      warningsOf: { kind: 'pageSurface', name: surface.name },
      plannable: true,
    });
    if (surface.navigation) {
      entries.push({
        kind: 'navigation',
        name: surface.name,
        version: surface.version,
        description: `${surface.navigation.description} (placement \`${surface.navigation.placement}\`)`,
        permissions: surface.permissions,
        schemas: {},
        relationships: [{ type: 'opens', target: `pageSurface:${surface.name}` }],
        // Authorable exactly when its surface is, for the roles its surface admits.
        catalog: surface.catalog?.authorable
          ? { authorable: true, ...(surface.catalog.roles ? { roles: surface.catalog.roles } : {}) }
          : undefined,
        plannable: true,
      });
    }
  }
  for (const resource of sources.resources.values()) {
    entries.push({
      kind: 'resource',
      name: resource.name,
      version: resource.version,
      description: resource.description,
      permissions: resource.permissions,
      schemas: {
        input: schemaKey('resource', resource.name, 'input'),
        output: schemaKey('resource', resource.name, 'output'),
      },
      relationships: [],
      catalog: resource.catalog,
      warningsOf: { kind: 'resource', name: resource.name },
      plannable: true,
    });
  }
  for (const action of sources.actions.values()) {
    entries.push({
      kind: 'action',
      name: action.name,
      version: action.version,
      description: action.description,
      permissions: action.permissions,
      schemas: {
        input: schemaKey('action', action.name, 'input'),
        output: schemaKey('action', action.name, 'output'),
      },
      relationships: [],
      catalog: action.catalog,
      warningsOf: { kind: 'action', name: action.name },
      plannable: true,
    });
  }
  for (const hook of sources.hooks.values()) {
    entries.push({
      kind: 'hook',
      name: hook.name,
      version: hook.version,
      description: hook.description,
      permissions: [],
      schemas: { input: schemaKey('hook', hook.name, 'input') },
      relationships: [],
      catalog: hook.catalog,
      warningsOf: { kind: 'hook', name: hook.name },
      plannable: true,
    });
  }
  for (const component of sources.components.values()) {
    entries.push({
      kind: 'component',
      name: component.name,
      version: component.version,
      description: component.description,
      permissions: [],
      schemas: { props: schemaKey('component', component.name, 'props') },
      relationships: [],
      catalog: component.catalog,
      warningsOf: { kind: 'component', name: component.name },
      plannable: false,
      label: component.label,
    });
  }

  const ids = new Set(entries.map((entry) => `${entry.kind}:${entry.name}`));
  const contractSchemas = contract.bundle.schemas;
  const schemas: CapabilityCatalog['schemas'] = {};
  const capabilities: CapabilityCatalog['capabilities'] = {};
  const diagnostics: CatalogDiagnostic[] = [];
  const warnings = contract.warnings;

  for (const entry of entries) {
    const id = `${entry.kind}:${entry.name}`;
    const diagnose = (
      code: string,
      severity: CatalogDiagnostic['severity'],
      message: string,
      remedy: string,
    ): void => {
      diagnostics.push({ code, severity, capability: id, message, fix: remedy });
    };
    for (const key of Object.values(entry.schemas)) {
      const schema = contractSchemas[key];
      if (schema !== undefined) schemas[key] = schema;
    }
    const relationships: CapabilityRelationship[] = [...entry.relationships];
    for (const relationship of entry.catalog?.relationships ?? []) {
      const checked = checkRelationship(relationship, entry, ids, contractSchemas);
      if (typeof checked === 'string') {
        diagnose(
          'catalog.relationship_invalid',
          'warning',
          `relationship to ${relationship.entity} is left out: ${checked}`,
          fix(
            entry.kind,
            entry.name,
            'point catalog.relationships[].field at a property and target at a registered capability',
          ),
        );
      } else {
        relationships.push(checked);
      }
    }

    const optedIn = entry.catalog?.authorable === true;
    let authorable = optedIn && entry.plannable;
    if (optedIn && !entry.plannable && entry.kind === 'slot') {
      diagnose(
        'catalog.slot_not_authorable',
        'info',
        `slot ${entry.name} has no access classes, so a plan's panel could not reach its own records there`,
        fix(entry.kind, entry.name, 'add accessClasses, or drop catalog.authorable'),
      );
    } else if (optedIn && !entry.plannable) {
      diagnose(
        `catalog.${entry.kind}_not_authorable`,
        'info',
        `${entry.kind} capabilities cannot be used by feature plans in catalog version ${CATALOG_VERSION}`,
        fix(entry.kind, entry.name, 'drop catalog.authorable until plans support this kind'),
      );
    }
    const effect = entry.kind === 'action' ? catalogEffect(entry.catalog) : undefined;
    if (authorable && entry.kind === 'action' && effect === undefined) {
      authorable = false;
      diagnose(
        'catalog.effect_unknown',
        'warning',
        `action ${entry.name} does not say what it changes, so a plan cannot use it as a step`,
        fix(entry.kind, entry.name, 'describe its effect in catalog.effect.description'),
      );
    }
    // A menu profile reads nothing, so a menu needs no permission (ADR-0041). A slot's or page
    // surface's own permissions may be empty: what a panel or page reads or calls carries its
    // own, and an installer sees those on the resources and actions it is granted.
    const needsPermissions = entry.kind === 'resource' || entry.kind === 'action';
    if (authorable && needsPermissions && entry.permissions.length === 0) {
      authorable = false;
      diagnose(
        'catalog.permissions_unknown',
        'warning',
        `${entry.kind} ${entry.name} declares no permissions, so an installer cannot see what granting it means`,
        fix(entry.kind, entry.name, 'list the permissions that guard it in permissions'),
      );
    }
    const unclear = entry.warningsOf
      ? warnings.filter(
          (warning) =>
            warning.kind === entry.warningsOf?.kind && warning.name === entry.warningsOf.name,
        )
      : [];
    if (authorable && unclear.length > 0) {
      authorable = false;
      const where = unclear.map((warning) => `${warning.field}${warning.path} (${warning.code})`);
      diagnose(
        'catalog.meaning_unknown',
        'warning',
        `the exported schema does not capture what ${entry.name} accepts or returns: ${where.join(', ')}`,
        fix(
          entry.kind,
          entry.name,
          'replace refinements and transforms with plain schema constraints, or describe the field in catalog.meaning',
        ),
      );
    }
    if (!optedIn && entry.plannable && entry.kind !== 'navigation' && entry.kind !== 'slot') {
      diagnose(
        'catalog.not_opted_in',
        'info',
        `${entry.kind} ${entry.name} is not offered to feature authoring`,
        fix(
          entry.kind,
          entry.name,
          'add catalog: { authorable: true } once its permissions and meaning are reviewed',
        ),
      );
    }

    const roles = capabilityRoles(id, entry.catalog?.roles, sources.roles, diagnostics);
    capabilities[id] = {
      kind: entry.kind,
      name: entry.name,
      version: entry.version,
      description: entry.description,
      ...(entry.catalog?.meaning === undefined ? {} : { meaning: entry.catalog.meaning }),
      authorable,
      ...(effect === undefined ? {} : { effect }),
      permissions: [...entry.permissions],
      schemas: { ...entry.schemas },
      relationships,
      ...(roles === undefined ? {} : { roles }),
      ...(entry.label === undefined ? {} : { label: entry.label }),
      ...(entry.menu === undefined ? {} : { menu: entry.menu }),
    };
  }
  const roles = catalogRoles(sources.roles);

  const nodes = rendererNodes();
  const catalog: CapabilityCatalog = {
    catalogVersion: CATALOG_VERSION,
    appId: contract.bundle.appId,
    environment: contract.bundle.environment,
    contract: contract.digest,
    capabilities,
    schemas,
    renderer: {
      uiTree: 1,
      nodes,
      pageNodes: nodes.filter((node) => !NON_PAGE_NODES.has(node)),
    },
    storage: storageSupport(sources),
    diagnostics,
    ...(roles === undefined ? {} : { roles }),
  };
  const bytes = canonicalBytes(catalog);
  const parsed = parseDocument('capability-catalog', bytes);
  return { catalog: parsed, canonicalJson: canonicalize(parsed), digest: digestBytes(bytes) };
}

/**
 * The catalog `storage` section: fixed support plus the access classes of each page surface, of
 * each slot that has some (panels list records there too) and of each replaceable region.
 */
function storageSupport(sources: ContractSources): StorageSupport {
  const surfaces: Record<string, SurfaceStorage> = {};
  for (const slot of sources.slots.values()) {
    if (!slot.accessClasses || slot.accessClasses.size === 0) continue;
    const accessClasses: Record<string, AccessClass> = {};
    const named = [...slot.accessClasses].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [name, accessClass] of named) accessClasses[name] = catalogAccessClass(accessClass);
    surfaces[slot.name] = { accessClasses };
  }
  const regions = [...sources.slots.values()].flatMap((slot) =>
    slot.region ? [slot.region.surface] : [],
  );
  for (const surface of [...(sources.pageSurfaces?.values() ?? []), ...regions]) {
    const accessClasses: Record<string, AccessClass> = {};
    const named = [...surface.accessClasses].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [name, accessClass] of named) accessClasses[name] = catalogAccessClass(accessClass);
    surfaces[surface.name] = {
      ...(surface.recordContext === undefined ? {} : { recordContext: surface.recordContext }),
      accessClasses,
    };
  }
  return {
    viewKinds: [...STORAGE_SUPPORT.viewKinds],
    fieldTypes: [...STORAGE_SUPPORT.fieldTypes],
    expressions: [...STORAGE_SUPPORT.expressions],
    limits: { ...STORAGE_SUPPORT.limits },
    surfaces,
  };
}

/** An access class as the catalog describes it (never its `authorize`). */
function catalogAccessClass(accessClass: RegisteredAccessClass): AccessClass {
  const [first, ...rest] = [...accessClass.operations].toSorted();
  if (first === undefined) throw new Error(`access class ${accessClass.name} has no operations`);
  const roles: NonNullable<AccessClass['roles']> = {};
  for (const [operation, names] of accessClass.roles) {
    const [role, ...more] = names;
    if (role !== undefined) roles[operation] = [role, ...more];
  }
  return {
    description: accessClass.description,
    anchor: {
      entity: accessClass.anchor.entity,
      ...(accessClass.anchor.context === undefined ? {} : { context: accessClass.anchor.context }),
    },
    operations: [first, ...rest],
    ...(Object.keys(roles).length === 0 ? {} : { roles }),
    ...(accessClass.writable === undefined ? {} : { writable: catalogWritable(accessClass) }),
  };
}

/** An access class's writable anchor (ADR-0039) as the catalog describes it. */
function catalogWritable(accessClass: RegisteredAccessClass): NonNullable<AccessClass['writable']> {
  const writable = accessClass.writable;
  const [first, ...rest] = writable?.not ?? [];
  if (writable === undefined || first === undefined) {
    throw new Error(`access class ${accessClass.name} has no writable values`);
  }
  return { field: writable.field, not: [first, ...rest], description: writable.description };
}

/** The pointer to the object holding the member `pointer` names. */
function parentPointer(pointer: string): string {
  return pointer.slice(0, pointer.lastIndexOf('/'));
}

/** A provider relationship as a catalog relationship, or why it is left out. */
function checkRelationship(
  relationship: CatalogRelationship,
  entry: Entry,
  ids: ReadonlySet<string>,
  schemas: Readonly<Record<string, unknown>>,
): CapabilityRelationship | string {
  if (relationship.type !== 'names') return `type ${String(relationship.type)} is not \`names\``;
  if (typeof relationship.entity !== 'string' || !/^[a-z][A-Za-z0-9]*$/.test(relationship.entity)) {
    return 'entity must be a lower camel-case name';
  }
  if (relationship.target !== undefined && !ids.has(relationship.target)) {
    return `target ${relationship.target} is not a capability of this catalog`;
  }
  const field = relationship.field;
  const pattern = /^(\/[A-Za-z0-9_]+){1,8}$/;
  const inSchema = Object.values(entry.schemas).some((key) => pointsInto(schemas[key], field));
  if (typeof field !== 'string' || !pattern.test(field) || !inSchema) {
    return `field ${field} is not a property of its ${Object.keys(entry.schemas).join(' or ')} schema`;
  }
  const label = relationship.label;
  if (label !== undefined) {
    // A sibling of `field` in the same element: `/items/name` beside `/items/id`.
    const named = Object.values(entry.schemas).some((key) => pointsInto(schemas[key], label));
    if (!pattern.test(label) || !named || parentPointer(label) !== parentPointer(field)) {
      return `label ${label} is not a property beside ${field}`;
    }
  }
  return {
    type: 'names',
    field,
    entity: relationship.entity,
    ...(relationship.target === undefined ? {} : { target: relationship.target }),
    ...(label === undefined ? {} : { label }),
    ...(relationship.description === undefined ? {} : { description: relationship.description }),
  };
}
