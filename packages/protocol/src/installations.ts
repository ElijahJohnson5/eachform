import { digestJson } from './canonical.ts';
import type {
  FeatureManifest,
  InstallationIndex,
  InstallationSnapshot,
} from './generated/types.ts';

type TenantEntry = InstallationIndex['tenants'][string];

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A sorted, unique, non-empty list, or `undefined` for none. */
function nonEmpty(names: ReadonlySet<string>): [string, ...string[]] | undefined {
  const [first, ...rest] = [...names].toSorted(byCodeUnit);
  return first === undefined ? undefined : [first, ...rest];
}

/**
 * Builds the installation index of `snapshot`: for each tenant, the hooks that any of its
 * installed artifacts has a guard for (the keys of the manifest's `logic`) and the slots any of
 * them has a UI tree in (the keys of its `ui`; also replaceable regions, ADR-0031). `manifests`
 * maps artifact digest to that artifact's built manifest. The index copies the snapshot's app,
 * environment, generation, `issuedAt` and `notAfter`, and binds to it by object digest. Mirrors
 * `eachform_protocol::installation_index_for`.
 *
 * @throws {Error} when an installed artifact has no manifest in `manifests`
 */
export function installationIndexFor(
  snapshot: InstallationSnapshot,
  manifests: ReadonlyMap<string, FeatureManifest>,
): InstallationIndex {
  const tenants = new Map<string, { hooks: Set<string>; slots: Set<string> }>();
  for (const installation of snapshot.installations) {
    const manifest = manifests.get(installation.artifact);
    if (manifest === undefined)
      throw new Error(`no manifest for artifact ${installation.artifact}`);
    const hooks = Object.keys(manifest.logic);
    const slots = Object.keys(manifest.ui);
    if (hooks.length === 0 && slots.length === 0) continue;
    const entry = tenants.get(installation.tenant) ?? { hooks: new Set(), slots: new Set() };
    for (const hook of hooks) entry.hooks.add(hook);
    for (const slot of slots) entry.slots.add(slot);
    tenants.set(installation.tenant, entry);
  }
  const index: InstallationIndex['tenants'] = {};
  for (const [tenant, entry] of [...tenants.entries()].toSorted(([a], [b]) => byCodeUnit(a, b))) {
    const hooks = nonEmpty(entry.hooks);
    const slots = nonEmpty(entry.slots);
    index[tenant] = { ...(hooks ? { hooks } : {}), ...(slots ? { slots } : {}) };
  }
  return {
    protocol: snapshot.protocol,
    app: snapshot.app,
    environment: { ...snapshot.environment },
    generation: snapshot.generation,
    snapshot: digestJson(snapshot),
    issuedAt: snapshot.issuedAt,
    notAfter: snapshot.notAfter,
    tenants: index,
  };
}

function entryOf(index: InstallationIndex, tenant: string): TenantEntry | undefined {
  return Object.hasOwn(index.tenants, tenant) ? index.tenants[tenant] : undefined;
}

/**
 * Whether `tenant` has a guard on `hook` in `index`. `false` proves absence only for an index
 * that verified under the trust root and is within its lease.
 */
export function indexHasGuard(index: InstallationIndex, tenant: string, hook: string): boolean {
  return entryOf(index, tenant)?.hooks?.includes(hook) === true;
}

/**
 * Whether `tenant` has an installed UI tree in `slot` (a slot or replaceable region) in `index`.
 * `false` proves absence only for an index that verified under the trust root and is within its
 * lease (ADR-0031: a region then renders its default without asking the runtime).
 */
export function indexHasPanel(index: InstallationIndex, tenant: string, slot: string): boolean {
  return entryOf(index, tenant)?.slots?.includes(slot) === true;
}
