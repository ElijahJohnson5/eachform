/**
 * What an authoring model sees (ADR-0023): the **brief** for one conversation, built only from
 *
 * - the Capability Catalog, reduced to the capabilities a plan may use (authorable ones, the
 *   contract schemas they reference, storage support) and the exact catalog and contract digests;
 * - the self-contained FeaturePlan schema (no external references) and its digest;
 * - the roles the host declares: the vocabulary of page audiences, and per page surface, action,
 *   access-class operation and permission who the host says may use it, marked as declared;
 * - the base revision being refined (the installed plan, or the previous valid draft) with its
 *   pins;
 * - the feature's synthetic preview fixtures (sample users with roles, sample records).
 *
 * It never contains credentials, endpoints, live records, user names or emails, other tenants'
 * data, non-authorable capabilities or catalog diagnostics. The brief has a canonical digest that
 * every turn records.
 */

import { digestJson } from '@eachform/protocol';
import type { CapabilityCatalog, FeaturePlan } from '@eachform/protocol';

import type { PreviewFixtures } from './fixtures.ts';
import { selfContainedPlanSchema } from './schema-bundle.ts';

/** Said wherever declared roles are shown: they describe, the host decides. */
export const HOST_DECIDES_NOTE =
  'Declared roles are what the app says about itself. They never grant access: the app decides who may open a page, read a record or run an action on every request, with its own rules.';

/** What a draft refines: the installed revision, or the conversation's previous valid draft. */
export type BriefBase =
  | {
      readonly kind: 'installed';
      readonly feature: string;
      readonly version: string;
      readonly artifactDigest: string;
      readonly manifestDigest: string;
      readonly plan: FeaturePlan;
    }
  | {
      readonly kind: 'draft';
      readonly feature: string;
      readonly conversation: string;
      readonly version: number;
      readonly planDigest: string;
      readonly plan: FeaturePlan;
    };

export interface BriefInputs {
  readonly catalog: CapabilityCatalog;
  readonly catalogDigest: string;
  readonly contractDigest: string;
  readonly base: BriefBase;
  readonly fixtures: PreviewFixtures | undefined;
}

export interface Brief {
  readonly document: Readonly<Record<string, unknown>>;
  readonly digest: string;
}

export type Capability = NonNullable<CapabilityCatalog['capabilities'][string]>;

/** The declared-roles section: vocabulary and who may use what, per kind (also the tool brief). */
export function declaredRoles(
  catalog: CapabilityCatalog,
  authorable: readonly Capability[],
): Readonly<Record<string, unknown>> {
  const by = (kind: string) =>
    Object.fromEntries(
      authorable
        .filter((capability) => capability.kind === kind && capability.roles !== undefined)
        .map((capability) => [capability.name, capability.roles]),
    );
  const permissions: Record<string, string[]> = {};
  for (const capability of authorable) {
    for (const permission of capability.permissions) {
      const roles = new Set(permissions[permission] ?? []);
      for (const role of capability.roles ?? []) roles.add(role);
      permissions[permission] = [...roles].toSorted();
    }
  }
  const accessClasses: Record<string, unknown> = {};
  for (const [surface, support] of Object.entries(catalog.storage?.surfaces ?? {})) {
    for (const [name, accessClass] of Object.entries(support?.accessClasses ?? {})) {
      accessClasses[`${surface}/${name}`] = {
        operations: accessClass?.operations ?? [],
        rolesPerOperation: accessClass?.roles ?? {},
      };
    }
  }
  return {
    declared: Object.fromEntries(
      Object.entries(catalog.roles ?? {}).map(([name, role]) => [name, role?.description ?? '']),
    ),
    note: HOST_DECIDES_NOTE,
    pageSurfaces: by('pageSurface'),
    navigation: by('navigation'),
    resources: by('resource'),
    actions: by('action'),
    accessClasses,
    permissionsUsedBy: permissions,
  };
}

/** The base as the model sees it: its pins and plan, nothing about the installation itself. */
function baseView(base: BriefBase): Record<string, unknown> {
  return base.kind === 'installed'
    ? {
        kind: 'installed revision',
        feature: base.feature,
        version: base.version,
        manifestDigest: base.manifestDigest,
        plan: base.plan,
      }
    : {
        kind: 'previous draft',
        feature: base.feature,
        draftVersion: base.version,
        planDigest: base.planDigest,
        plan: base.plan,
      };
}

/** Builds the brief for one turn. Pure: the same inputs give the same document and digest. */
export function buildBrief(inputs: BriefInputs): Brief {
  const { catalog } = inputs;
  const capabilities: Record<string, unknown> = {};
  const authorable: Capability[] = [];
  const schemaKeys = new Set<string>();
  for (const [id, capability] of Object.entries(catalog.capabilities).toSorted(([a], [b]) =>
    a < b ? -1 : 1,
  )) {
    if (!capability?.authorable) continue;
    authorable.push(capability);
    for (const key of Object.values(capability.schemas)) if (key) schemaKeys.add(key);
    const { kind, name, version, description, meaning, permissions, schemas, relationships } =
      capability;
    capabilities[id] = {
      kind,
      name,
      version,
      description,
      ...(meaning === undefined ? {} : { meaning }),
      permissions,
      schemas,
      // Only edges to capabilities a plan can use.
      relationships: relationships.filter(
        (edge) => edge.target === undefined || catalog.capabilities[edge.target]?.authorable,
      ),
      ...(capability.effect === undefined ? {} : { effect: capability.effect }),
      ...(capability.roles === undefined ? {} : { declaredRoles: capability.roles }),
    };
  }
  const schemas = Object.fromEntries(
    [...schemaKeys].toSorted().flatMap((key) => {
      const schema = catalog.schemas[key];
      return schema === undefined ? [] : [[key, schema]];
    }),
  );
  const planSchema = selfContainedPlanSchema();
  const document = {
    brief: 1,
    app: catalog.appId,
    pins: { catalog: inputs.catalogDigest, contract: inputs.contractDigest },
    planSchema: { digest: planSchema.digest, schema: planSchema.schema },
    capabilities,
    schemas,
    ...(catalog.storage === undefined ? {} : { storage: catalog.storage }),
    roles: declaredRoles(catalog, authorable),
    base: baseView(inputs.base),
    ...(inputs.fixtures === undefined
      ? {}
      : {
          fixtures: {
            note: 'Synthetic sample data for the preview only. No real customer, user or record.',
            ...inputs.fixtures,
          },
        }),
  };
  return { document, digest: digestJson(document) };
}
