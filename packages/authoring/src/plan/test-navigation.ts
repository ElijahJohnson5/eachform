/**
 * Test support for menu plans (ADR-0041): a generic host with one menu, `app.navigation`
 * (entries `jobs` reserved, `customers`, `team`, `reports`, `customize` reserved; feature pages
 * of `custom.page`), and a plan that arranges it. Names are generic: nothing here is a product
 * feature.
 */

import { digestJson } from '@eachform/protocol';
import type { CapabilityCatalog, FeaturePlan, MenuProfile } from '@eachform/protocol';
import { createEachformServer, jsonSchema, navEntry } from '@eachform/server';

import type { StorageHost } from './test-plans.ts';

export const MENU = 'app.navigation';

/** The menu test host; `edit` changes the catalog before its digest is taken. */
export function navigationHost(
  edit: (catalog: CapabilityCatalog) => void = () => undefined,
  options: { readonly pages?: boolean } = {},
): StorageHost {
  const server = createEachformServer({
    appId: 'fieldservice',
    environment: 'development',
    permissions: { 'jobs.read': { description: 'Read jobs' } },
    roles: {
      technician: { description: 'Works jobs' },
      supervisor: { description: 'Runs the team' },
    },
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  });
  server.pageSurface('custom.page', {
    version: '1.0.0',
    description: 'A feature page.',
    context: jsonSchema({ type: 'object', additionalProperties: false, properties: {} }),
    permissions: ['jobs.read'],
    navigation: { placement: 'main', description: 'Main navigation' },
    authorize: () => true,
  });
  server.navigation(MENU, {
    version: '1.0.0',
    description: 'The main navigation.',
    label: 'The main menu',
    entries: [
      navEntry('jobs', { label: 'Jobs', href: '/jobs', reserved: true }),
      navEntry('customers', { label: 'Customers', href: '/customers' }),
      navEntry('team', { label: 'Team', href: '/team', roles: ['supervisor'] }),
      navEntry('reports', { label: 'Reports', href: '/reports' }),
      navEntry('customize', { label: 'Customize', href: '/customize', reserved: true }),
    ],
    ...(options.pages === false
      ? {}
      : { pages: { surface: 'custom.page', href: (slug: string) => `/custom/${slug}` } }),
    catalog: { authorable: true },
  });
  const contract = server.exportContract();
  const catalog: CapabilityCatalog = structuredClone(server.exportCatalog().catalog);
  edit(catalog);
  return {
    contract: contract.bundle,
    contractDigest: contract.digest,
    catalog,
    catalogDigest: digestJson(catalog),
  };
}

/** Team first as “Crew”, the equipment page and Reports under “Tools”, Customers hidden. */
export const PROFILE: MenuProfile = {
  items: [
    { entry: 'team', label: 'Crew' },
    { group: 'Tools', items: [{ page: 'equipment' }, { entry: 'reports' }] },
  ],
  hidden: [{ entry: 'customers' }],
};

/** A plan that only arranges the menu. */
export function navigationPlan(
  host: StorageHost,
  profile: MenuProfile = structuredClone(PROFILE),
): FeaturePlan {
  return {
    planVersion: 1,
    feature: { id: 'team-menu', version: '1.0.0' },
    pins: { catalog: host.catalogDigest, contract: host.contractDigest },
    permissions: [],
    pages: {},
    navigation: { [MENU]: profile },
  };
}
