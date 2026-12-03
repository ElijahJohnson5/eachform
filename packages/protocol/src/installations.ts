import { digestJson } from './canonical.ts';
import type {
  FeatureManifest,
  InstallationIndex,
  InstallationSnapshot,
} from './generated/types.ts';

/**
 * Builds the installation index of `snapshot`: for each tenant, the hooks that any of its
 * installed artifacts has a guard for (the keys of the manifest's `logic`). `manifests` maps
 * artifact digest to that artifact's built manifest. The index copies the snapshot's app,
 * environment, generation, `issuedAt` and `notAfter`, and binds to it by object digest. Mirrors
 * `adaptive_protocol::installation_index_for`.
 *
 * @throws {Error} when an installed artifact has no manifest in `manifests`
 */
export function installationIndexFor(
  snapshot: InstallationSnapshot,
  manifests: ReadonlyMap<string, FeatureManifest>,
): InstallationIndex {
  const tenants = new Map<string, Set<string>>();
  for (const installation of snapshot.installations) {
    const manifest = manifests.get(installation.artifact);
    if (manifest === undefined)
      throw new Error(`no manifest for artifact ${installation.artifact}`);
    const hooks = Object.keys(manifest.logic);
    if (hooks.length === 0) continue;
    const set = tenants.get(installation.tenant) ?? new Set<string>();
    for (const hook of hooks) set.add(hook);
    tenants.set(installation.tenant, set);
  }
  const index: InstallationIndex['tenants'] = {};
  for (const [tenant, hooks] of [...tenants.entries()].toSorted(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const [first, ...rest] = [...hooks].toSorted();
    if (first !== undefined) index[tenant] = { hooks: [first, ...rest] };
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

/**
 * Whether `tenant` has a guard on `hook` in `index`. `false` proves absence only for an index
 * that verified under the trust root and is within its lease.
 */
export function indexHasGuard(index: InstallationIndex, tenant: string, hook: string): boolean {
  const entry = Object.hasOwn(index.tenants, tenant) ? index.tenants[tenant] : undefined;
  return entry !== undefined && entry.hooks.includes(hook);
}
