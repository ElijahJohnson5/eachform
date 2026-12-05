import { readdirSync, readFileSync } from 'node:fs';

import { canonicalize } from '@eachform/protocol';
import type { CapabilityCatalog, FeaturePlan } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { checkPlan } from '../plan/check.ts';
import { lowerPlan } from '../plan/lower.ts';
import { catalog, contract, plans } from '../test-fixtures.ts';
import { normalizePlan } from './normalize.ts';

const regressions = new URL('../plan/regressions/', import.meta.url);
const regressionPlans = readdirSync(regressions)
  .filter((name) => name.endsWith('.plan.json'))
  .map((name): [string, unknown] => [
    name,
    JSON.parse(readFileSync(new URL(name, regressions), 'utf8')),
  ]);

const pagePlans: [string, unknown][] = [
  ...plans.map((plan, index): [string, unknown] => [`reference ${index}`, plan]),
  ...regressionPlans,
].filter(([, plan]) => Object.keys(Reflect.get(Object(plan), 'pages') ?? {}).length > 0);

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the scheduled-jobs reference plan: single `view` pages
const scheduledRaw = plans[2] as FeaturePlan;

describe('normalizePlan', () => {
  it.each(pagePlans)('lowers %s to the same bundle and the same verdict', (_name, value) => {
    const original = checkPlan({ plan: value, catalog, contract });
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fixtures are schema-valid plans
    const normalized = normalizePlan(value as FeaturePlan);
    const check = checkPlan({ plan: normalized, catalog, contract });
    expect(check.ok).toBe(original.ok);
    expect(check.diagnostics.map((d) => d.code)).toEqual(original.diagnostics.map((d) => d.code));
    if (!original.ok || !original.plan || !check.plan) return;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated by checkPlan
    const capabilities = catalog as CapabilityCatalog;
    const before = lowerPlan(original.plan, capabilities);
    const after = lowerPlan(check.plan, capabilities);
    expect(after.manifestDigest).toBe(before.manifestDigest);
    expect(after.files).toEqual(before.files);
  });

  it('turns a single view into view `view` and is idempotent', () => {
    const normalized = normalizePlan(scheduledRaw);
    const page = normalized.pages['scheduled-jobs'];
    expect(page?.view).toBeUndefined();
    expect(page?.views?.map((view) => view.id)).toEqual(['view']);
    expect(canonicalize(normalizePlan(normalized))).toBe(canonicalize(normalized));
    expect(scheduledRaw.pages['scheduled-jobs']?.view).toBeDefined();
  });
});
