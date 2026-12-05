// Guards in plans (ADR-0022): the checker's guard diagnostics and the guard lowering, against the
// reference app's committed catalog, contract and guard plans (eachform/plans/guards). Nothing in
// the checker or the lowering branches on these features.
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { digestJson, validateValue } from '@eachform/protocol';
import type { CapabilityCatalog, FeaturePlan } from '@eachform/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandIo } from '../commands.ts';
import { buildSourceBundle } from '../source-bundle.ts';
import { checkPlan } from './check.ts';
import type { PlanCheck } from './check.ts';
import { planBuild } from './commands.ts';
import { guardStem, lowerGuards } from './guard-lower.ts';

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

function guardPlan(name: (typeof PLANS)[number] = 'installation-compliance'): FeaturePlan {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked by every test first
  return readJson(`plans/guards/${name}.plan.json`) as FeaturePlan;
}

const check = (value: unknown, against: unknown = catalog): PlanCheck =>
  checkPlan({ plan: value, catalog: against, contract });

/** The plan with `edit` applied to a deep copy. */
function edited(edit: (plan: FeaturePlan) => void): FeaturePlan {
  const copy = structuredClone(guardPlan());
  edit(copy);
  return copy;
}

/** The pages of a page plan of the reference app. */
function guardPlanPages(): FeaturePlan['pages'] {
  const pages = Reflect.get(Object(readJson('plans/scheduled-jobs.plan.json')), 'pages');
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a committed, checked plan
  return pages as FeaturePlan['pages'];
}

/** A command's output, collected. */
function collect(lines: string[] = []): CommandIo {
  return {
    stdout: (line) => lines.push(line),
    stderr: () => undefined,
    sleep: async () => undefined,
    now: () => 0,
  };
}

/** A generated guard's program: its import and call, without the rule data. */
const program = (text: string): string => text.slice(text.indexOf('import'), text.indexOf('('));

const rulesOf = (plan: FeaturePlan) => plan.guards?.['job.beforeComplete']?.rules ?? [];

/** Diagnostics as `code pointer`. */
const codes = (result: PlanCheck): string[] =>
  result.diagnostics.map((d) => `${d.code} ${d.pointer}`);

describe('guard plans', () => {
  it.each(PLANS)('%s checks clean against the reference catalog', (name) => {
    const result = check(guardPlan(name));
    expect(result.diagnostics).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('refuses an unknown field, a mistyped or impossible comparison and a bad placeholder', () => {
    const plan = edited((p) => {
      const [photos, checklist, approval] = rulesOf(p);
      if (!photos || !checklist || !approval) throw new Error('fixture changed');
      photos.require = { count: '/job/kind', atLeast: 3 };
      photos.deny.message = '{count:/job/valueCents} photos';
      checklist.when = { field: '/job/kind', equals: 'industrial' };
      checklist.require = { field: '/evidence/checklistDone', equals: true };
      approval.when = { all: [{ field: '/job/kind', greaterThan: 1 }] };
      approval.require = { field: '/evidence/checklistComplete', equals: 'yes' };
    });
    const result = check(plan);
    expect(result.ok).toBe(false);
    const at = '/guards/job.beforeComplete/rules';
    expect(codes(result)).toEqual([
      `plan.guard.condition_type ${at}/0/require/atLeast`,
      `plan.guard.message_placeholder ${at}/0/deny/message`,
      `plan.guard.condition_value ${at}/1/when/equals`,
      `plan.guard.field_unknown ${at}/1/require/field`,
      `plan.guard.condition_type ${at}/2/when/all/0/greaterThan`,
      `plan.guard.condition_type ${at}/2/require/equals`,
    ]);
    const byCode = (code: string) => result.diagnostics.find((d) => d.code === code);
    expect(byCode('plan.guard.field_unknown')).toMatchObject({
      message: '`/evidence/checklistDone` is not a field of the `job.beforeComplete` input',
      alternative: expect.stringContaining('`/evidence/checklistComplete`'),
    });
    expect(byCode('plan.guard.condition_value')?.alternative).toBe(
      'Use one of: "commercial", "standard".',
    );
    expect(byCode('plan.guard.message_placeholder')?.alternative).toContain(
      '`/evidence/verifiedPhotoRefs`',
    );
  });

  it('refuses duplicate rule ids, deep nesting, an unavailable hook and empty plans', () => {
    const deep = edited((p) => {
      const [photos, checklist] = rulesOf(p);
      if (!photos || !checklist) throw new Error('fixture changed');
      checklist.id = 'photos';
      photos.require = { all: [{ any: [{ all: [{ any: [{ present: '/job/id' }] }] }] }] };
    });
    expect(codes(check(deep))).toEqual([
      'plan.guard.condition_depth /guards/job.beforeComplete/rules/0/require/all/0/any/0/all/0/any/0',
      'plan.guard.rule_id /guards/job.beforeComplete/rules/1/id',
    ]);

    const elsewhere = edited((p) => {
      const guard = p.guards?.['job.beforeComplete'];
      if (!guard) throw new Error('fixture changed');
      p.guards = { 'job.beforeCancel': guard };
    });
    const unavailable = check(elsewhere);
    expect(codes(unavailable)).toEqual(['plan.guard.unavailable /guards/job.beforeCancel']);
    expect(unavailable.diagnostics[0]?.alternative).toBe(
      'Use an authorable hook: `job.beforeComplete`.',
    );

    // Pages and guards share a plan since ADR-0026 (mixed-plans.test.ts).
    const mixed = check(
      edited((p) => {
        p.pages = { ...guardPlanPages() };
        p.permissions = ['jobs.read'];
      }),
    );
    expect(codes(mixed).filter((code) => code.startsWith('plan.guard'))).toEqual([]);

    const empty = check(
      edited((p) => {
        delete p.guards;
      }),
    );
    expect(codes(empty)).toEqual(['plan.empty /pages']);
  });

  it('explains a hook the provider has not opted in', () => {
    const closed = structuredClone(catalog);
    const hook = closed.capabilities['hook:job.beforeComplete'];
    if (!hook) throw new Error('catalog changed');
    hook.authorable = false;
    const result = check(guardPlan(), closed);
    expect(codes(result)).toContain('plan.guard.unavailable /guards/job.beforeComplete');
    expect(result.diagnostics.find((d) => d.code === 'plan.guard.unavailable')?.message).toBe(
      'hook `job.beforeComplete` is not offered to feature plans (the host has not offered it to feature authoring)',
    );
  });
});

describe('lowerGuards', () => {
  it('writes a template, one generated guard per hook and the acceptance cases', () => {
    const plan = guardPlan();
    const acceptance = readJson('plans/guards/installation-compliance.acceptance.json');
    const lowered = lowerGuards(plan, catalog, acceptance);
    expect(lowered.files.map((f) => f.path)).toEqual([
      'feature.json',
      'hooks/job-before-complete.ts',
      'tests/acceptance.json',
    ]);
    expect(JSON.parse(lowered.files[0]?.text ?? '')).toEqual({
      protocol: 1,
      id: 'installation-compliance',
      version: '2.0.0',
      description: plan.feature.description,
      requires: {
        slots: {},
        resources: {},
        actions: {},
        hooks: { 'job.beforeComplete': '^1.0.0' },
        components: {},
      },
      permissions: [],
      ui: {},
      logic: { 'job.beforeComplete': 'hooks/job-before-complete.ts' },
    });
    // The rule data is the plan's rules verbatim, with the plan's digest as provenance.
    const source = lowered.files[1]?.text ?? '';
    const data: unknown = JSON.parse(
      source.slice(source.indexOf('defineRuleGuard(') + 16, source.lastIndexOf(');')),
    );
    expect(data).toEqual({
      protocol: 1,
      hook: 'job.beforeComplete',
      plan: digestJson(plan),
      rules: rulesOf(plan),
    });
    expect(lowered.rules['job.beforeComplete']).toBe(digestJson(data));
    expect(source).toContain("import { defineRuleGuard } from '@eachform/guest';");
    expect(JSON.parse(lowered.files[2]?.text ?? '')).toEqual(
      JSON.parse(JSON.stringify(acceptance)),
    );
  });

  it('is deterministic and differs only in the rule data between the two plans', () => {
    const [a, b] = PLANS.map((name) => lowerGuards(guardPlan(name), catalog));
    expect(lowerGuards(guardPlan(), catalog)).toEqual(a);
    expect(program(a?.files[1]?.text ?? '')).toBe(program(b?.files[1]?.text ?? ''));
    expect(a?.rules['job.beforeComplete']).not.toBe(b?.rules['job.beforeComplete']);
  });

  it('names generated sources after the hook', () => {
    expect(guardStem('job.beforeComplete')).toBe('job-before-complete');
    expect(guardStem('invoice.beforeSendV2')).toBe('invoice-before-send-v2');
  });
});

describe('eachform plan build with guards', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'eachform-guard-plan-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('prints the source digest that feature push records for the written directory', async () => {
    const lines: string[] = [];
    await planBuild(collect(lines), {
      plan: path('plans/guards/installation-compliance.plan.json'),
      catalog: path(CATALOG),
      contract: path(CONTRACT),
      out: dir,
      acceptance: path('plans/guards/installation-compliance.acceptance.json'),
    });
    const packed = buildSourceBundle(dir);
    expect(lines).toContain(
      `source ${packed.sourceDigest} (eachform feature push ${dir}, then build)`,
    );
    expect(packed.skipped).toEqual([]);
    expect(Object.keys(packed.bundle.files).toSorted()).toEqual([
      'feature.json',
      'hooks/job-before-complete.ts',
      'tests/acceptance.json',
    ]);
    expect(await readFile(join(dir, 'hooks/job-before-complete.ts'), 'utf8')).toContain(
      'defineRuleGuard(',
    );
  });

  it('refuses acceptance cases for a page plan', async () => {
    await expect(
      planBuild(collect(), {
        plan: path('plans/scheduled-jobs.plan.json'),
        catalog: path(CATALOG),
        contract: path(CONTRACT),
        out: dir,
        acceptance: path('plans/guards/installation-compliance.acceptance.json'),
      }),
    ).rejects.toThrow('--acceptance is for plans with guards');
  });
});
