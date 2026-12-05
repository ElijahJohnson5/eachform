// Pages and guards in one plan (ADR-0026): the Installation Compliance plans (eachform/plans/
// compliance) check against the reference catalog, and lower into ONE source bundle whose pages
// are exactly what the page lowering writes and whose guard is exactly the guard lowering's
// program. Nothing here branches on the feature.
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { validateValue } from '@eachform/protocol';
import type { CapabilityCatalog, FeaturePlan } from '@eachform/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandIo } from '../commands.ts';
import { buildSourceBundle } from '../source-bundle.ts';
import { checkPlan } from './check.ts';
import { planBuild } from './commands.ts';
import { lowerGuards } from './guard-lower.ts';
import { lowerPlan } from './lower.ts';

const eachform = new URL('../../../../apps/reference-field-service/eachform/', import.meta.url);
const path = (relative: string): string => new URL(relative, eachform).pathname;
const readJson = (relative: string): unknown => JSON.parse(readFileSync(path(relative), 'utf8'));

const CATALOG = 'contracts/fieldservice.catalog.json';
const CONTRACT = 'contracts/fieldservice.contract.json';
function loadCatalog(): CapabilityCatalog {
  const value = readJson(CATALOG);
  validateValue('capability-catalog', value);
  return value;
}
const catalog = loadCatalog();
const contract = readJson(CONTRACT);
const PLANS = ['installation-compliance', 'installation-compliance-2500'] as const;

function mixedPlan(name: (typeof PLANS)[number] = 'installation-compliance'): FeaturePlan {
  const value = readJson(`plans/compliance/${name}.plan.json`);
  validateValue('feature-plan', value);
  return value;
}

/** The same plan without its guards: what the page lowering alone makes of it. */
function pagesOnly(plan: FeaturePlan): FeaturePlan {
  const { guards: _guards, ...rest } = structuredClone(plan);
  return rest;
}

/** The same plan with only its guards (no pages, no collections, no permissions). */
function guardsOnly(plan: FeaturePlan): FeaturePlan {
  const { collections: _collections, ...rest } = structuredClone(plan);
  return { ...rest, pages: {}, permissions: [] };
}

function collect(lines: string[] = []): CommandIo {
  return {
    stdout: (line) => lines.push(line),
    stderr: () => undefined,
    sleep: async () => undefined,
    now: () => 0,
  };
}

const program = (text: string): string => text.slice(text.indexOf('import'), text.indexOf('('));
const dataOf = (text: string): unknown =>
  JSON.parse(text.slice(text.indexOf('defineRuleGuard(') + 16, text.lastIndexOf(');')));

describe('plans with pages and guards', () => {
  it.each(PLANS)('%s checks against the reference catalog (no plan.guard.mixed)', (name) => {
    const result = checkPlan({ plan: mixedPlan(name), catalog, contract });
    expect(result.ok).toBe(true);
    // The same warning the scheduled-jobs plan has: the job page needs its job id.
    expect(result.diagnostics.map((d) => `${d.severity} ${d.code} ${d.pointer}`)).toEqual([
      'warning plan.binding.optional_context /pages/job-inspection/views/0/source/input/jobId',
    ]);
  });

  it('lowers into one template bundle: the declared pages as the page lowering writes them, and the guard', () => {
    const plan = mixedPlan();
    const lowered = lowerGuards(plan, catalog);
    const declared = lowerPlan(pagesOnly(plan), catalog);
    expect(lowered.files.map((f) => f.path)).toEqual([
      'feature.json',
      'pages/job-inspection.json',
      'pages/outstanding-inspections.json',
      'pages/record-inspection.json',
      'storage.json',
      'hooks/job-before-complete.ts',
    ]);
    // Every declared file byte for byte (the page trees and the storage document).
    for (const file of declared.files.filter((f) => f.path !== 'manifest.json')) {
      expect(lowered.files.find((f) => f.path === file.path)?.text).toBe(file.text);
    }
    const template: unknown = JSON.parse(lowered.files[0]?.text ?? '');
    expect(template).toEqual({
      protocol: 1,
      id: 'installation-compliance',
      version: '3.0.0',
      description: plan.feature.description,
      requires: { ...declared.manifest.requires, hooks: { 'job.beforeComplete': '^1.0.0' } },
      permissions: ['inspections.write', 'jobs.read'],
      ui: {},
      logic: { 'job.beforeComplete': 'hooks/job-before-complete.ts' },
      pages: declared.manifest.pages,
      storage: 'storage.json',
    });
    expect(declared.manifest.requires.actions).toEqual({ 'jobs.recordInspection': '^1.0.0' });
    expect(lowered.pages?.manifestDigest).toBe(declared.manifestDigest);
  });

  it('generates the same guard program as a guard-only plan, with the plan digest as provenance', () => {
    const plan = mixedPlan();
    const mixed = lowerGuards(plan, catalog).files.at(-1)?.text ?? '';
    const alone = lowerGuards(guardsOnly(plan), catalog).files.at(-1)?.text ?? '';
    expect(program(mixed)).toBe(program(alone));
    const data = dataOf(mixed);
    const aloneData = dataOf(alone);
    expect(Reflect.get(Object(data), 'rules')).toEqual(Reflect.get(Object(aloneData), 'rules'));
    expect(Reflect.get(Object(data), 'plan')).not.toBe(Reflect.get(Object(aloneData), 'plan'));
  });

  it('a guard-only plan still lowers exactly as before (no pages, no storage)', () => {
    const lowered = lowerGuards(guardsOnly(mixedPlan()), catalog);
    expect(lowered.files.map((f) => f.path)).toEqual([
      'feature.json',
      'hooks/job-before-complete.ts',
    ]);
    expect(lowered.pages).toBeUndefined();
    expect(Object.keys(Object(JSON.parse(lowered.files[0]?.text ?? '')))).not.toContain('pages');
  });

  it('the two thresholds differ only in the guard data and the version', () => {
    const [a, b] = PLANS.map((name) => lowerGuards(mixedPlan(name), catalog));
    const pageFiles = (bundle: typeof a) =>
      bundle?.files.filter((f) => f.path.startsWith('pages/') || f.path === 'storage.json');
    expect(pageFiles(a)).toEqual(pageFiles(b));
    expect(a?.rules['job.beforeComplete']).not.toBe(b?.rules['job.beforeComplete']);
  });
});

describe('eachform plan build with pages and guards', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'eachform-mixed-plan-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('prints the page and storage digests and the source digest feature push records', async () => {
    const lines: string[] = [];
    await planBuild(collect(lines), {
      plan: path('plans/compliance/installation-compliance.plan.json'),
      catalog: path(CATALOG),
      contract: path(CONTRACT),
      out: dir,
    });
    const declared = lowerPlan(pagesOnly(mixedPlan()), catalog);
    for (const [id, page] of Object.entries(declared.manifest.pages ?? {})) {
      expect(lines).toContain(`page ${id} ${page?.ui.digest ?? ''}`);
    }
    expect(lines).toContain(`storage ${declared.manifest.storage?.digest ?? ''}`);
    const packed = buildSourceBundle(dir);
    expect(packed.skipped).toEqual([]);
    expect(lines).toContain(
      `source ${packed.sourceDigest} (eachform feature push ${dir}, then build)`,
    );
  });
});
