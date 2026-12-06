// A layout and guards in one plan (ADR-0031, ADR-0022): against the reference catalog, a plan that
// rearranges the job page and adds the completion guard checks, and lowers into ONE source bundle
// whose layout is exactly what the page lowering writes, named by the template's `ui` for the
// build worker to pin beside the compiled guard. Plans without a layout keep their bytes.
import { readFileSync } from 'node:fs';

import { digestJson, validateValue } from '@eachform/protocol';
import type { CapabilityCatalog, FeaturePlan, PlanRegion } from '@eachform/protocol';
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
const REGION = 'job.details.main';
const LAYOUT_PATH = 'regions/job-details-main.json';

function plan(name: string): FeaturePlan {
  const value = readJson(name);
  validateValue('feature-plan', value);
  return value;
}

/** Photos first, then the checklist; the summary hidden. */
const PHOTOS_FIRST: PlanRegion = {
  layout: [{ cells: [{ block: 'jobPhotos' }] }, { cells: [{ block: 'jobChecklist' }] }],
};

/** The plan-built completion guard with the job page rearranged: photos first, no summary. */
function guardedLayout(): FeaturePlan {
  const guards = plan('plans/guards/installation-compliance.plan.json');
  return {
    ...guards,
    feature: { id: 'guarded-layout', version: '1.0.0' },
    pins: { catalog: digestJson(catalog), contract: digestJson(contract) },
    permissions: ['jobs.read'],
    regions: { [REGION]: PHOTOS_FIRST },
  };
}

/** The same plan without its guards: what the page lowering alone makes of it. */
function layoutOnly(value: FeaturePlan): FeaturePlan {
  const { guards: _guards, ...rest } = structuredClone(value);
  return rest;
}

/** A generated guard source without its provenance: the program and the rules. */
const withoutPlan = (text = ''): string =>
  text.slice(text.indexOf('import')).replace(/"plan": "sha256:[0-9a-f]{64}"/, '');

const templateOf = (files: readonly { path: string; text: string }[]): unknown =>
  JSON.parse(files[0]?.text ?? 'null');

describe('plans with a layout and guards', () => {
  it('checks against the reference catalog', () => {
    const result = checkPlan({ plan: guardedLayout(), catalog, contract });
    expect(result.diagnostics.map((d) => `${d.severity} ${d.code} ${d.pointer}`)).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('lowers into one template bundle: the layout as the page lowering writes it, and the guard', () => {
    const value = guardedLayout();
    const lowered = lowerGuards(value, catalog);
    const declared = lowerPlan(layoutOnly(value), catalog);
    expect(lowered.files.map((f) => f.path)).toEqual([
      'feature.json',
      LAYOUT_PATH,
      'hooks/job-before-complete.ts',
    ]);
    expect(lowered.files[1]?.text).toBe(declared.files.find((f) => f.path === LAYOUT_PATH)?.text);
    expect(templateOf(lowered.files)).toEqual({
      protocol: 1,
      id: 'guarded-layout',
      version: '1.0.0',
      description: 'Rearranges: The job page.',
      requires: {
        slots: { [REGION]: '^1.0.0' },
        resources: {},
        actions: {},
        hooks: { 'job.beforeComplete': '^1.0.0' },
        components: { jobChecklist: '^1.0.0', jobPhotos: '^1.0.0' },
      },
      permissions: ['jobs.read'],
      ui: { [REGION]: LAYOUT_PATH },
      logic: { 'job.beforeComplete': 'hooks/job-before-complete.ts' },
    });
    expect(lowered.pages?.manifestDigest).toBe(declared.manifestDigest);
  });

  it('is deterministic, and the guard program is the guard-only plan’s', () => {
    const value = guardedLayout();
    const first = lowerGuards(value, catalog);
    expect(lowerGuards(structuredClone(value), catalog)).toEqual(first);
    const { regions: _regions, ...guardsOnly } = value;
    const alone = lowerGuards({ ...guardsOnly, permissions: [] }, catalog);
    // The same program and rules; only the provenance (the plan digest) differs.
    expect(withoutPlan(first.files.at(-1)?.text)).toBe(withoutPlan(alone.files.at(-1)?.text));
  });

  it('carries the layout beside pages and collections too', () => {
    const mixed = plan('plans/compliance/installation-compliance.plan.json');
    const value: FeaturePlan = {
      ...mixed,
      regions: { [REGION]: PHOTOS_FIRST },
    };
    expect(checkPlan({ plan: value, catalog, contract }).ok).toBe(true);
    const lowered = lowerGuards(value, catalog);
    expect(lowered.files.map((f) => f.path)).toContain(LAYOUT_PATH);
    expect(templateOf(lowered.files)).toMatchObject({
      ui: { [REGION]: LAYOUT_PATH },
      pages: lowered.pages?.manifest.pages,
      storage: 'storage.json',
    });
  });

  // Same plan, same bytes: carrying layouts and menu profiles changed nothing for plans without
  // one (re-pinned to the catalog with the main menu, ADR-0041, then with writable anchors,
  // ADR-0039, then with labelled host choices, ADR-0035: only the plan digest in each source's
  // provenance moved).
  it.each([
    [
      'plans/guards/installation-compliance.plan.json',
      'sha256:47c2c4e4a8ff03348f5d523137bd230ea1ab99076ff3bfb17a38f0a5ab3b2308',
    ],
    [
      'plans/compliance/installation-compliance.plan.json',
      'sha256:31605b90b8932c0c9853bdad275cf196d9cbcd1ba50941d80385ce355a60cda1',
    ],
  ])('%s keeps its source digest', (name, digest) => {
    expect(lowerGuards(plan(name), catalog).sourceDigest).toBe(digest);
  });
});
