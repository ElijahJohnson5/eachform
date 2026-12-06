// FieldOps' main menu (ADR-0041) against the reference catalog: a plan that arranges it checks,
// lowers to one menu tree, and lowers beside the completion guard into one template bundle that
// names the profile by path for the build worker to pin.
import { readFileSync } from 'node:fs';

import { digestJson, validateValue } from '@eachform/protocol';
import type { CapabilityCatalog, FeaturePlan, MenuProfile } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { checkPlan } from './check.ts';
import { lowerGuards } from './guard-lower.ts';
import { lowerPlan } from './lower.ts';

const eachform = new URL('../../../../apps/reference-field-service/eachform/', import.meta.url);
const readJson = (relative: string): unknown =>
  JSON.parse(readFileSync(new URL(relative, eachform).pathname, 'utf8'));

function loadCatalog(): CapabilityCatalog {
  const value = readJson('contracts/fieldservice.catalog.json');
  validateValue('capability-catalog', value);
  return value;
}
const catalog = loadCatalog();
const contract = readJson('contracts/fieldservice.contract.json');
const MENU = 'app.navigation';
const PATH = 'navigation/app-navigation.json';

/** Equipment right after Jobs, Customers and Team under “Office”, Scheduled jobs hidden. */
const PROFILE: MenuProfile = {
  items: [
    { page: 'equipment' },
    { group: 'Office', items: [{ entry: 'customers' }, { entry: 'team' }] },
  ],
  hidden: [{ page: 'scheduled-jobs' }],
};

function menuPlan(): FeaturePlan {
  return {
    planVersion: 1,
    feature: { id: 'studio-tenant-menu', version: '1.0.0' },
    pins: { catalog: digestJson(catalog), contract: digestJson(contract) },
    permissions: [],
    pages: {},
    navigation: { [MENU]: PROFILE },
  };
}

describe('the reference main menu', () => {
  it('is offered with its entries, Jobs and Customize reserved', () => {
    const menu = catalog.capabilities[`slot:${MENU}`];
    expect(menu).toMatchObject({ authorable: true, label: 'The main menu' });
    expect(menu?.menu?.entries.map((e) => `${e.id}${e.reserved ? ' (reserved)' : ''}`)).toEqual([
      'jobs (reserved)',
      'customers',
      'team',
      'customize (reserved)',
    ]);
  });

  it('checks and lowers a plan that arranges it', () => {
    const result = checkPlan({ plan: menuPlan(), catalog, contract });
    expect(result.diagnostics).toEqual([]);
    const bundle = lowerPlan(menuPlan(), catalog);
    expect(bundle.manifest.ui[MENU]?.path).toBe(PATH);
    expect(bundle.manifest.description).toBe('Rearranges: The main menu.');
  });

  it('lowers beside the completion guard, the profile named by path', () => {
    const guards = readJson('plans/guards/installation-compliance.plan.json');
    validateValue('feature-plan', guards);
    const value: FeaturePlan = {
      ...menuPlan(),
      ...(guards.guards ? { guards: guards.guards } : {}),
    };
    expect(checkPlan({ plan: value, catalog, contract }).ok).toBe(true);
    const lowered = lowerGuards(value, catalog);
    expect(lowered.files.map((f) => f.path)).toEqual([
      'feature.json',
      PATH,
      'hooks/job-before-complete.ts',
    ]);
    const template: unknown = JSON.parse(lowered.files[0]?.text ?? 'null');
    expect(template).toMatchObject({
      requires: { slots: { [MENU]: '^1.0.0' } },
      ui: { [MENU]: PATH },
    });
    expect(lowered.files[1]?.text).toBe(
      lowerPlan(menuPlan(), catalog).files.find((f) => f.path === PATH)?.text,
    );
  });
});
